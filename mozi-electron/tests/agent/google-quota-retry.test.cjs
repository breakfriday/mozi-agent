const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createLoader = require('../helpers/load-ts.cjs');
const dir = path.resolve(__dirname, '../../src/agent/runtime/pi/providers/google');
const quota = (delay, id = 'GenerateContentPaidTierInputTokensPerModelPerMinute') => ({ error: {
  code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for metric: input tokens per minute.', details: [
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay },
    { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: id }] },
  ],
} });
const nested = body => ({ error: { code: 429, message: JSON.stringify(body) } });
const post = { method: 'POST', body: '{}' };
const url = 'http://localhost/models/test:streamGenerateContent?alt=sse';

test('parse structured minute quotas and protobuf durations, not generic billing text', () => {
  const { googleQuotaDelayMs } = createLoader()(path.join(dir, 'quota-retry.ts'));
  assert.equal(googleQuotaDelayMs(nested(quota('22s'))), 22000);
  assert.equal(googleQuotaDelayMs(quota('7.5000001s')), 7501);
  for (const body of [quota('22s', 'RequestsPerDay'), quota('invalid'), quota('-1s'), quota(undefined),
    { error: { code: 429, message: 'billing; retry in 22s' } }]) assert.equal(googleQuotaDelayMs(body), undefined);
});

test('one retry only; over-budget delay and billing pass through; waits are cancellable', async () => {
  const { quotaRetryFetch } = createLoader()(path.join(dir, 'quota-retry.ts'));
  for (const [body, count] of [[quota('0.001s'), 2], [quota('61s'), 1], [quota('1s', 'Billing'), 1]]) {
    let calls = 0;
    const result = await quotaRetryFetch(async () => { calls++; return Response.json(body, { status: 429 }); })(url, post);
    assert.equal(calls, count); assert.deepEqual(await result.json(), body);
  }
  const abort = new AbortController(); let calls = 0;
  const pending = quotaRetryFetch(async () => { calls++; return Response.json(quota('4s'), { status: 429 }); })(url, { ...post, signal: abort.signal });
  setTimeout(() => abort.abort(), 30);
  await assert.rejects(pending, { name: 'AbortError' }); assert.equal(calls, 1);
});

test('real Pi + Google SDK: tool runs once, 429 retries identical next request in same prompt', async t => {
  const sdk = await import('@earendil-works/pi-coding-agent');
  const load = createLoader({ '@earendil-works/pi-coding-agent': sdk });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mozi-google-quota-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'fixture.txt'), 'tool evidence');
  const requests = [], times = [];
  const server = require('node:http').createServer(async (req, res) => {
    let payload = ''; for await (const chunk of req) payload += chunk;
    requests.push(payload); times.push(performance.now());
    if (requests.length === 2) { res.writeHead(429, { 'content-type': 'application/json' }); res.end(JSON.stringify(quota('0.05s'))); return; }
    const part = requests.length === 1 ? { functionCall: { name: 'read', args: { path: 'fixture.txt' } } } : { text: 'finished' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }] })}\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const runtime = await sdk.ModelRuntime.create({ authPath: path.join(root, 'auth.json'), modelsPath: path.join(root, 'models.json'),
    modelsStorePath: path.join(root, 'cache.json'), allowModelNetwork: false });
  runtime.registerProvider('google', { api: 'google-generative-ai', baseUrl: `http://127.0.0.1:${server.address().port}/v1beta`, models: [
    { id: 'quota-test', name: 'Fixture', input: ['text'], maxTokens: 1024, contextWindow: 32000, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  ] });
  await runtime.setRuntimeApiKey('google', 'fixture-only');
  const { googlePlugin } = load(path.join(dir, 'index.ts'));
  const { PiSessionFactory } = load(path.resolve(dir, '../../sessions/session-factory.ts'));
  const manager = sdk.SessionManager.inMemory(root);
  const session = await new PiSessionFactory({ cwd: root, dataDir: root }, undefined, googlePlugin.configureAgent).create(manager,
    { cwd: root, sessionId: manager.getSessionId() }, { runtime, model: runtime.getModel('google', 'quota-test') });
  t.after(() => session.dispose());
  await session.prompt('Read fixture.txt and answer.'); await session.waitForIdle();
  assert.equal(requests.length, 3); assert.equal(requests[1], requests[2]); assert.match(requests[2], /tool evidence/);
  assert.ok(times[2] - times[1] >= 49);
  const messages = manager.getBranch().filter(e => e.type === 'message').map(e => e.message);
  assert.equal(messages.filter(m => m.role === 'toolResult').length, 1);
  assert.equal(messages.at(-1).content[0].text, 'finished');
});
