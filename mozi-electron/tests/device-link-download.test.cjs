const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { WebSocket } = require('ws');
const load = require('./helpers/load-ts.cjs')();

const { DeviceLinkDownloadService } = load(
  path.resolve(__dirname, '../src/main/device-link/download.service.ts'),
);
const { DeviceLinkService } = load(
  path.resolve(__dirname, '../src/main/services/device-link/device-link.service.ts'),
);

test('download service serves token-gated files with HEAD, Range 206, 416, and expiry handling', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mozi-download-'));
  const filePath = path.join(root, '设计方案.txt');
  const content = '0123456789abcdefghijklmnopqrstuvwxyz';
  await fs.writeFile(filePath, content, 'utf8');

  const downloads = new DeviceLinkDownloadService();
  const server = http.createServer((req, res) => {
    if (!downloads.handleRequest(req, res)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const ticket = await downloads.registerFile(filePath);
    assert.equal(ticket.name, '设计方案.txt');
    assert.equal(ticket.size, Buffer.byteLength(content));

    // HEAD 请求
    const headRes = await fetch(`${baseUrl}/download/${ticket.token}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(Number(headRes.headers.get('content-length')), ticket.size);

    // 全量 GET
    const fullRes = await fetch(`${baseUrl}/download/${ticket.token}`);
    assert.equal(fullRes.status, 200);
    assert.match(fullRes.headers.get('content-disposition') ?? '', /filename\*=UTF-8''/);
    assert.equal(await fullRes.text(), content);

    // Range 206
    const rangeRes = await fetch(`${baseUrl}/download/${ticket.token}`, {
      headers: { Range: 'bytes=10-15' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 10-15/${ticket.size}`);
    assert.equal(await rangeRes.text(), 'abcdef');

    // 越界 Range 416
    const badRangeRes = await fetch(`${baseUrl}/download/${ticket.token}`, {
      headers: { Range: 'bytes=999-1005' },
    });
    assert.equal(badRangeRes.status, 416);

    // 未知 token 404
    const missingRes = await fetch(`${baseUrl}/download/nonexistent-token`);
    assert.equal(missingRes.status, 404);

    // 过期 token 404
    const expiredTicket = await downloads.registerFile(filePath, { ttlMs: -10 });
    const expiredRes = await fetch(`${baseUrl}/download/${expiredTicket.token}`);
    assert.equal(expiredRes.status, 404);
  } finally {
    downloads.dispose();
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('DeviceLinkService streams text chunks to WS client and routes delivery_ack without polluting history', async () => {
  const acks = [];
  const service = new DeviceLinkService(
    { host: '127.0.0.1', port: 0, path: '/ws' },
    {
      onDeliveryAck: (ack, client) => acks.push({ ack, clientId: client.clientId }),
    },
  );
  const status = await service.start();
  const wsUrl = status.wsEndpoints[0];

  const receivedFrames = [];
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.on('message', (data) => {
    receivedFrames.push(JSON.parse(data.toString('utf8')));
  });

  try {
    const stream = service.createTextStream({ title: 'Mozi 输出', flushIntervalMs: 25 });
    stream.push('你好，');
    stream.push('世界！');
    await new Promise((r) => setTimeout(r, 45));
    stream.push('完成。');
    const summary = stream.end('done');

    assert.equal(summary.deliveredCount, 1);
    assert.equal(summary.text, '你好，世界！完成。');

    await new Promise((r) => setTimeout(r, 40));

    assert.equal(receivedFrames[0].type, 'text_stream_start');
    assert.equal(receivedFrames[0].streamId, stream.streamId);
    assert.equal(receivedFrames[0].title, 'Mozi 输出');

    const deltas = receivedFrames.filter((f) => f.type === 'text_stream_delta');
    assert.equal(deltas.map((d) => d.delta).join(''), '你好，世界！完成。');

    const endFrame = receivedFrames.find((f) => f.type === 'text_stream_end');
    assert.ok(endFrame);
    assert.equal(endFrame.status, 'done');

    // 历史记录合并为 1 条完整 outgoing 文本
    const history = service.getHistory();
    assert.equal(history.length, 1);
    assert.equal(history[0].direction, 'outgoing');
    assert.equal(history[0].text, '你好，世界！完成。');

    // 发送 delivery_ack 不应进入 history
    ws.send(JSON.stringify({ type: 'delivery_ack', id: 'dl_123', status: 'saved' }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(acks.length, 1);
    assert.equal(acks[0].ack.id, 'dl_123');
    assert.equal(acks[0].ack.status, 'saved');
    assert.equal(service.getHistory().length, 1);
  } finally {
    ws.close();
    await service.dispose();
  }
});
