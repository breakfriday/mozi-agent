const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const load = require('../helpers/load-ts.cjs')();
const { openaiPlugin } = load(path.resolve(__dirname, '../../src/agent/runtime/pi/providers/openai/index.ts'));
const credentialPolicy = id => ({ shared: id === openaiPlugin.id });
const { ProviderAuthManager } = load(path.resolve(__dirname, '../../src/agent/runtime/pi/providers/provider-auth-manager.ts'));
const { CredentialRepository } = load(path.resolve(__dirname, '../../src/agent/runtime/pi/providers/credential-repository.ts'));
const { isAgentRequest, isProviderAuthEvent, isResponseFor } = load(path.resolve(__dirname, '../../../shared/agent/validation.ts'));
const tick = () => new Promise(resolve => setImmediate(resolve));
const credential = { type: 'oauth', access: 'expired', refresh: 'refresh', expires: 0, projectId: 'fixture' };
function fixture(t, login, timeout = 10000) {
  const events = []; let committed = 0, removed = 0;
  const manager = new ProviderAuthManager({ policy: id => id === openaiPlugin.id ? openaiPlugin.oauth : undefined,
    runtime: async () => ({ login }), emit: s => {
    assert.equal(isProviderAuthEvent({ protocolVersion: 1, kind: 'provider.auth', state: s }), true); events.push(s);
  }, committed: async () => { committed++; }, removeCredential: async () => { removed++; }, timeoutMs: timeout });
  t.after(() => manager.dispose());
  return { manager, events, get committed() { return committed; }, get removed() { return removed; } };
}
const waitForAbort = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
test('OAuth returns immediately, deduplicates starts and accepts only its active callback prompt', async t => {
  let received, calls = 0;
  const f = fixture(t, async (_id, type, interaction) => {
    calls++; assert.equal(type, 'oauth');
    interaction.notify({ type: 'auth_url', url: 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture' });
    received = await interaction.prompt({ type: 'text', message: 'provider message' }); return credential;
  });
  const first = f.manager.start('openai');
  assert.equal(f.manager.start('openai').loginId, first.loginId); await tick();
  const state = f.manager.status('openai'); assert.equal(calls, 1); assert.equal(state.phase, 'waiting');
  const input = { providerId: 'openai', loginId: first.loginId, promptId: state.prompt.id, callbackUrl: '1//refresh' };
  assert.throws(() => f.manager.submit(input), e => e.code === 'INVALID_ARGUMENT');
  input.callbackUrl = 'http://127.0.0.1:1455/auth/callback?code=fixture&state=fixture&client_id=fixture';
  f.manager.submit(input); await tick();
  assert.equal(received, input.callbackUrl); assert.equal(f.committed, 1);
  assert.equal(f.manager.status('openai').phase, 'succeeded');
  assert.equal(f.manager.status('openai').prompt, undefined);
  assert.throws(() => f.manager.submit(input), e => e.code === 'INVALID_ARGUMENT');
});
test('automatic callback completion dismisses manual input', async t => {
  let complete;
  const f = fixture(t, async (_id, _type, interaction) => {
    void interaction.prompt({ type: 'text', message: 'paste' }).catch(() => {});
    await new Promise(resolve => { complete = resolve; }); return credential;
  });
  f.manager.start('openai'); await tick(); complete(); await tick();
  assert.equal(f.manager.status('openai').phase, 'succeeded'); assert.equal(f.manager.status('openai').prompt, undefined);
});
test('cancel and logout prevent late commit and reject stale login IDs', async t => {
  const f = fixture(t, async (_id, _type, interaction) => waitForAbort(interaction.signal));
  const first = f.manager.start('openai'); await tick(); f.manager.cancel('openai', first.loginId);
  assert.equal(f.manager.status('openai').phase, 'cancelled');
  const second = f.manager.start('openai'); await tick(); assert.notEqual(first.loginId, second.loginId);
  assert.throws(() => f.manager.cancel('openai', first.loginId));
  await f.manager.logout('openai');
  assert.equal(f.committed, 0); assert.equal(f.removed, 1); assert.equal(f.manager.status('openai').phase, 'idle');
});
test('timeouts abort login and provider errors are sanitized', async t => {
  const f = fixture(t, async (_id, _type, interaction) => waitForAbort(interaction.signal), 15);
  f.manager.start('openai'); await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(f.manager.status('openai').phase, 'expired');
  const g = fixture(t, async () => { throw new Error('access_token=secret'); });
  g.manager.start('openai'); await tick(); assert.equal(g.manager.status('openai').phase, 'failed');
  assert.ok(!JSON.stringify(g.events).includes('secret'));
});
function repository(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mozi-auth-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'auth.json'); return { repo: new CredentialRepository(file, credentialPolicy), file };
}
test('runtime snapshots share refresh serialization and never inherit OAuth credentials after logout', async t => {
  const { repo, file } = repository(t); await repo.modify('openai', async () => credential);
  const a = repo.snapshot(repo.readAll());
  const b = repo.snapshot(repo.readAll()); a.activate(); b.activate(); let refreshed = 0;
  const refresh = async current => {
    if (current.expires === 0) { refreshed++; await tick(); return { ...current, access: 'new', expires: Date.now() + 100000 }; } return current;
  };
  await Promise.all([a.store.modify('openai', refresh), b.store.modify('openai', refresh)]);
  assert.equal(refreshed, 1); assert.equal((await a.store.read('openai')).access, 'new');
  await repo.delete('openai'); assert.equal(await a.store.read('openai'), undefined); assert.equal(await b.store.read('openai'), undefined);
  const reopened = repo.snapshot(repo.readAll()); reopened.activate();
  assert.equal(await reopened.store.read('openai'), undefined); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
test('logout removes the result of an in-flight refresh', async t => {
  const { repo } = repository(t); await repo.modify('openai', async () => credential); let release;
  const refresh = repo.modify('openai', async value => { await new Promise(resolve => { release = resolve; }); return { ...value, access: 'rotated' }; });
  await tick(); const logout = repo.delete('openai'); release(); await Promise.all([refresh, logout]); assert.equal(repo.readAll().openai, undefined);
});
test('protocol rejects malformed auth data; logs redact callback URLs and credentials', () => {
  const request = { protocolVersion: 1, kind: 'request', requestId: 'r', method: 'provider.auth.submit', params: {
    providerId: 'openai', loginId: 'l', promptId: 'p', callbackUrl: 'http://127.0.0.1:1455/auth/callback?code=secret' } };
  assert.equal(isAgentRequest(request), true);
  assert.equal(isAgentRequest({ ...request, params: { ...request.params, callbackUrl: 1 } }), false);
  assert.equal(isResponseFor('provider.auth.start', { protocolVersion: 1, kind: 'response', requestId: 'r', ok: true,
    result: { providerId: 'openai', loginId: 'l', phase: 'starting', revision: 1, access: 'secret' } }), false);
  const logging = load(path.resolve(__dirname, '../../../shared/agent/logging.ts')); const logs = [];
  logging.configureAgentLogging({ enabled: true, level: 'debug', payloads: true }, item => logs.push(item));
  logging.createAgentLogger('main').debug('test', request, { access: 'access-secret', refresh: 'refresh-secret', authUrl: 'url-secret' });
  assert.ok(!JSON.stringify(logs).includes('secret')); logging.configureAgentLogging({ enabled: false });
});

test('a provider that resolves after cancellation cannot persist a login', async t => {
  let release;
  const f = fixture(t, async () => { await new Promise(resolve => { release = resolve; }); return credential; });
  const login = f.manager.start('openai'); await tick();
  f.manager.cancel('openai', login.loginId); release(); await tick();
  assert.equal(f.committed, 0); assert.equal(f.manager.status('openai').phase, 'cancelled');
});

test('OpenAI Sign in with ChatGPT persists a stable deviceId, validates 1455 callbacks and releases its port on cancel', async t => {
  const { openaiPlugin } = load(path.resolve(__dirname, '../../src/agent/runtime/pi/providers/openai/index.ts'));
  const { getOrCreateDeviceId } = load(path.resolve(__dirname, '../../src/agent/runtime/pi/providers/openai/provider.ts'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mozi-openai-oauth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const firstId = getOrCreateDeviceId(dir);
  const secondId = getOrCreateDeviceId(dir);
  assert.equal(firstId, secondId);
  assert.equal(fs.statSync(path.join(dir, 'device.json')).mode & 0o777, 0o600);
  assert.equal(
    openaiPlugin.oauth.normalizeInput('http://localhost:1455/auth/callback?code=c&state=s&client_id=cid'),
    'http://127.0.0.1:1455/auth/callback?code=c&state=s&client_id=cid',
  );
  assert.throws(() => openaiPlugin.oauth.normalizeInput('http://127.0.0.1:1455/auth/callback?code=c&state=s'), e => e.code === 'INVALID_ARGUMENT');
  const sdk = await import('@earendil-works/pi-coding-agent');
  const runtime = await sdk.ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, credentials: {
    read: async () => undefined, list: async () => [], delete: async () => {},
    modify: async (_id, fn) => fn(undefined),
  } });
  runtime.registerProvider('openai', openaiPlugin.createConfig({ cwd: dir, agentDir: dir, onInvalidGrant: () => {} }));
  openaiPlugin.validateRuntime(runtime, { cwd: dir, agentDir: dir, onInvalidGrant: () => {} });
  assert.ok(runtime.getModels('openai').some(m => m.id === 'gpt-6-sol'));
  const controller = new AbortController(); let ready;
  const opened = new Promise(resolve => { ready = resolve; });
  const login = runtime.login('openai', 'oauth', {
    signal: controller.signal,
    notify: event => { if (event.type === 'auth_url') ready(event.url); },
    prompt: async () => waitForAbort(controller.signal),
  });
  const outcome = login.then(() => 'unexpected', () => 'cancelled');
  try {
    const url = new URL(await opened);
    assert.equal(url.origin, 'https://auth.openai.com');
    assert.equal(url.pathname, '/api/accounts/authorize');
    assert.equal(url.searchParams.get('ext_agent_host_id'), `urn:uuid:${firstId}`);
    assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:1455/auth/callback');
  } finally { controller.abort(); }
  assert.equal(await outcome, 'cancelled');
  await tick();
  await assert.rejects(fetch('http://127.0.0.1:1455/auth/callback'));
});

test('OpenAI runtime exposes builtin gpt-6.3-astra with supported thinking levels', async t => {
  const sdk = await import('@earendil-works/pi-coding-agent');
  const { openaiPlugin } = load(path.resolve(__dirname, '../../src/agent/runtime/pi/providers/openai/index.ts'));
  const { thinkingLevels } = load(path.resolve(__dirname, '../../src/agent/runtime/pi/providers/provider-view.ts'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mozi-openai-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = await sdk.ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, credentials: {
    read: async () => undefined, list: async () => [], delete: async () => {},
    modify: async (_id, fn) => fn(undefined),
  } });
  runtime.registerProvider('openai', openaiPlugin.createConfig({ cwd: dir, agentDir: dir, onInvalidGrant: () => {} }));
  openaiPlugin.validateRuntime(runtime, { cwd: dir, agentDir: dir, onInvalidGrant: () => {} });
  const models = runtime.getModels('openai');
  const astra63 = models.filter(m => m.id === 'gpt-6.3-astra');
  assert.equal(astra63.length, 1);
  assert.equal(astra63[0].name, 'GPT-6.3 Astra');
  assert.equal(astra63[0].api, 'openai-responses');
  assert.equal(astra63[0].contextWindow, 272_000);
  assert.deepEqual([...thinkingLevels(astra63[0])], ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('Google AI Ultra validates loopback callbacks, releases its port on cancel and reports invalid grants', async () => {
  const { googleAiUltraPlugin } = load(path.resolve(__dirname, '../../src/agent/runtime/pi/providers/google-ai-ultra/index.ts'));
  assert.equal(
    googleAiUltraPlugin.oauth.normalizeInput('http://localhost:43123/oauth2callback?code=c&state=s'),
    'http://127.0.0.1:43123/oauth2callback?code=c&state=s',
  );
  assert.throws(
    () => googleAiUltraPlugin.oauth.normalizeInput('http://127.0.0.1/oauth2callback?code=c&state=s'),
    e => e.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => googleAiUltraPlugin.oauth.normalizeInput('http://127.0.0.1:43123/oauth2callback?code=c'),
    e => e.code === 'INVALID_ARGUMENT',
  );
  const sdk = await import('@earendil-works/pi-coding-agent');
  let invalidGrants = 0;
  const runtime = await sdk.ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, credentials: {
    read: async () => undefined, list: async () => [], delete: async () => {},
    modify: async (_id, fn) => fn(undefined),
  } });
  googleAiUltraPlugin.validateRuntime(runtime, { cwd: os.tmpdir(), agentDir: os.tmpdir(), onInvalidGrant: () => { invalidGrants++; } });
  const provider = runtime.getProvider('google-ai-ultra');
  assert.ok(provider?.auth.oauth);
  await assert.rejects(
    provider.auth.oauth.refresh({ type: 'oauth', access: 'expired', refresh: 'r', expires: 0 }, new AbortController().signal),
    /Google AI Ultra 凭据刷新失败/,
  );
  assert.equal(invalidGrants, 1);

  const controller = new AbortController(); let ready;
  const opened = new Promise(resolve => { ready = resolve; });
  const login = runtime.login('google-ai-ultra', 'oauth', {
    signal: controller.signal,
    notify: event => { if (event.type === 'auth_url') ready(event.url); },
    prompt: async () => waitForAbort(controller.signal),
  });
  const outcome = login.then(() => 'unexpected', () => 'cancelled');
  let redirect;
  try {
    const url = new URL(await opened);
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.pathname, '/o/oauth2/v2/auth');
    redirect = url.searchParams.get('redirect_uri');
    const redirectUrl = new URL(redirect);
    assert.equal(redirectUrl.hostname, '127.0.0.1');
    assert.equal(redirectUrl.pathname, '/oauth2callback');
    assert.ok(redirectUrl.port);
  } finally { controller.abort(); }
  assert.equal(await outcome, 'cancelled');
  await tick();
  await assert.rejects(fetch(redirect));
});
