import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { createExplorerPanel, panelAsk } from '../bin/lib/remote/mascot/explorerPanel.mjs';
import { AskCommand, createMascotChat } from '../bin/lib/remote/mascot/ask.mjs';

test('panelAsk: chuỗi đơn thành mảng, giới hạn số tệp, bỏ câu trống', () => {
  assert.equal(panelAsk({ text: '  ' }, 10), null);
  assert.deepEqual(panelAsk({ text: 'a', folder: '', files: 'C:\\x' }, 10).place, { folder: null, files: ['C:\\x'] });
  assert.deepEqual(panelAsk({ text: 'a', folder: 'C:\\d', files: ['1', 2, '3', '4'] }, 2).place, { folder: 'C:\\d', files: ['1', '3'] });
});

test('khung: tắt thì không chạy cửa sổ; bật lên nhận lại hội thoại đang dở', async () => {
  const written = [];
  let spawned = 0;
  let child;
  const panel = createExplorerPanel({
    home: () => 'C:\\h', onEvent: () => {},
    spawnImpl: () => {
      spawned++;
      child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
      child.stdin.on('data', (d) => written.push(...String(d).trim().split('\n').map(JSON.parse)));
      return child;
    },
  });
  panel.chat({ t: AskCommand.CHAT, id: '1', role: 'user', text: 'hi' });
  panel.chat({ t: 'state', state: 'idle' });
  assert.equal(spawned, 0);
  panel.set(true);
  child.stdout.write('{"t":"ready"}\n');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(written.map((m) => m.id), ['1']);
  panel.close();
});

test('replyAt: thư mục và tệp chọn chỉ đi kèm đúng câu đó', async () => {
  const sent = [];
  const socket = { connected: true, timeout: () => ({ emitWithAck: async (_e, body) => { sent.push(body); return { ok: false, error: 'busy' }; } }) };
  const chat = createMascotChat({ socket: () => socket, send: () => {}, lang: 'en' });
  await chat.replyAt('what is this', null, { folder: 'C:\\work', files: ['C:\\work\\a.txt'] });
  await chat.ask('again');
  assert.equal(sent[0].working_dir, 'C:\\work');
  assert.match(sent[0].text, /a\.txt/);
  assert.equal(sent[1].working_dir, undefined);
});

test('khung hiện nguyên văn thay bản rút gọn; nút mở chỉ còn khi chữ bị rút mà không có nguyên văn', async () => {
  const written = [];
  let child;
  const panel = createExplorerPanel({
    home: () => 'C:\h', onEvent: () => {},
    spawnImpl: () => {
      child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
      child.stdin.on('data', (d) => written.push(...String(d).trim().split('\n').map(JSON.parse)));
      return child;
    },
  });
  panel.set(true);
  child.stdout.write('{"t":"ready"}\n');
  await new Promise((r) => setImmediate(r));
  const row = (id, extra) => panel.chat({ t: AskCommand.CHAT, id, role: 'assistant', text: 'ngắn', url: 'https://a.vn/s', ...extra });
  row('1', { more: true, full: 'đoạn **đầy đủ**' });
  row('2', { more: true });
  row('3', {});
  assert.deepEqual(written.map((m) => [m.text, !!m.url, 'full' in m]), [['đoạn **đầy đủ**', false, false], ['ngắn', true, false], ['ngắn', false, false]]);
  panel.close();
});
