const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const load = require('./helpers/load-ts.cjs')();
const { DeviceLinkUploadService } = load(path.resolve(__dirname, '../src/main/device-link/upload.service.ts'));

test('upload creates directory, preserves bytes, rejects oversized/wrong-field uploads and cleans partials', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mozi-upload-'));
  const dir = path.join(root, 'upload');
  const saved = [];
  const upload = new DeviceLinkUploadService(dir, 32, file => saved.push(file));
  const server = http.createServer((req, res) => upload.handleRequest(req, res));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/upload`;
  async function send(text, field = 'file') {
    const form = new FormData();
    form.append(field, new Blob([text]), '你好.txt');
    return fetch(url, { method: 'POST', body: form });
  }
  try {
    const response = await send('hello');
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.name, '你好.txt');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, body.name);
    assert.equal(saved[0].savedPath, path.join(dir, body.storedName));
    assert.equal(saved[0].size, 5);
    assert.equal(await fs.readFile(path.join(dir, body.storedName), 'utf8'), 'hello');
    const second = await (await send('other')).json();
    assert.notEqual(second.storedName, body.storedName);
    assert.equal((await send('x'.repeat(40))).status, 413);
    assert.equal((await send('hello', 'wrong')).status, 400);
    await new Promise(r => setTimeout(r, 30));
    assert.equal((await fs.readdir(dir)).length, 2);
    assert.equal(saved.length, 2, 'failed uploads must not publish success records');
  } finally {
    await new Promise(r => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
});
