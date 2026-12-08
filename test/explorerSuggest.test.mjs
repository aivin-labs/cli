import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createExplorerSuggester, selectionPayload } from '../bin/lib/remote/mascot/explorerSuggest.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivin-suggest-'));
const file = (name, content) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
};
const note = file('note.txt', 'hop dong thue 24 thang');
const photo = file('photo.png', Buffer.from([1, 2, 3]));
const secret = file('.env', 'TOKEN=abc');
const outside = path.join(os.tmpdir(), 'elsewhere.txt');

test('sends text or image of one file, names only for several, never secrets or outside files', async () => {
  fs.writeFileSync(outside, 'x');
  assert.deepEqual(await selectionPayload([dir], [note]), { names: ['note.txt'], text: 'hop dong thue 24 thang' });
  assert.deepEqual(await selectionPayload([dir], [photo]), { names: ['photo.png'], image: 'AQID' });
  assert.deepEqual(await selectionPayload([dir], [note, secret, photo]), { names: ['note.txt', 'photo.png'] });
  assert.equal(await selectionPayload([dir], [secret]), null);
  assert.equal(await selectionPayload([dir], [outside]), null);
  assert.equal(await selectionPayload([dir], [dir]), null);
});

const server = (calls, reply = { ok: true, json: async () => ({ suggestions: ['a', 'b', 'c'] }) }) => async (url, init) => {
  calls.push({ url, init });
  return reply;
};
const suggester = (fetchImpl, more = {}) => createExplorerSuggester({
  serverUrl: 'https://x.test/', deviceToken: () => 'tok', roots: [dir], paused: () => false, dwellMs: 5, fetchImpl, ...more,
});

test('only the last selection is sent, and its answer is cached', async () => {
  const calls = [];
  const suggest = suggester(server(calls));
  const [first, last] = await Promise.all([suggest([photo], 'vi'), suggest([note], 'vi')]);
  assert.equal(first, null);
  assert.deepEqual(last, ['a', 'b', 'c']);
  assert.deepEqual(await suggest([note], 'vi'), ['a', 'b', 'c']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://x.test/plugins/device-agent/explorer/suggestions');
  assert.equal(calls[0].init.headers['x-aivin-device-token'], 'tok');
});

test('an empty selection cancels, a paused computer or an old server gives nothing', async () => {
  const calls = [];
  const suggest = suggester(server(calls));
  const [waiting] = await Promise.all([suggest([note], 'vi'), suggest([], 'vi')]);
  assert.equal(waiting, null);
  assert.equal(await suggester(server(calls), { paused: () => true })([note], 'vi'), null);
  assert.equal(calls.length, 0);
  assert.equal(await suggester(server(calls, { ok: false }))([note], 'vi'), null);
});
