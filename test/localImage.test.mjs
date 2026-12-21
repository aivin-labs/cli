import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildLocalImageTool, buildLocalPictureTool } from '../bin/lib/remote/localImage.mjs';

class ToolError extends Error { constructor(code, message) { super(message); this.code = code; } }
const tool = (fetchImpl, created = []) => buildLocalImageTool({
  connector: () => ({ port: 1, key: 'k' }), resolve: (_e, p) => path.resolve(p), display: (_e, p) => p,
  undoOf: () => ({ created: (p) => created.push(p), commit() {} }), DeviceToolError: ToolError,
  schema: () => ({}), str: () => ({}), num: () => ({}), fetchImpl,
});

test('llm.image: trả đường dẫn LightCode đã lưu, ghi để hoàn tác', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'img-'));
  const saved = path.join(dir, 'a-1.png');
  const created = [];
  const t = tool(async (_url, init) => {
    assert.equal(JSON.parse(init.body).output_path, path.join(dir, 'a.png'));
    fs.writeFileSync(saved, 'xy');
    return { ok: true, status: 200, json: async () => ({ ok: true, path: saved, provider: 'chatgpt-web' }) };
  }, created);
  const out = await t.handler({ prompt: 'p', destinationPath: path.join(dir, 'a.png') }, {}, {});
  assert.deepEqual(out, { path: saved, bytes: 2, provider: 'chatgpt-web' });
  assert.deepEqual(created, [saved]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('llm.image: hết lượt / bản LightCode cũ → lỗi', async () => {
  const t = tool(async () => ({ ok: false, status: 404, json: async () => { throw new Error('html'); } }));
  await assert.rejects(t.handler({ prompt: 'p', destinationPath: 'x.png' }, {}, {}), /404/);
});

test('llm.picture: trả nội dung ảnh và không để lại tệp', async () => {
  let dir;
  const t = buildLocalPictureTool({
    connector: () => ({ port: 1, key: 'k' }), DeviceToolError: ToolError, schema: () => ({}), str: () => ({}), num: () => ({}),
    fetchImpl: async (_url, init) => {
      const { output_path: out, aspect_ratio: ratio, provider } = JSON.parse(init.body);
      assert.equal(ratio, '16:9');
      assert.equal(provider, 'chatgpt-web');
      dir = path.dirname(out);
      fs.writeFileSync(out, 'xy');
      return { ok: true, status: 200, json: async () => ({ ok: true, path: out, mime_type: 'image/png', provider: 'chatgpt-web', model: 'web' }) };
    },
  });
  const out = await t.handler({ prompt: 'p', aspect_ratio: '16:9', provider: 'chatgpt-web' }, {});
  assert.deepEqual(out, { data: Buffer.from('xy').toString('base64'), mime_type: 'image/png', provider: 'chatgpt-web', model: 'web' });
  assert.equal(fs.existsSync(dir), false);
});
