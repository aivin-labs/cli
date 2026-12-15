import { spawn } from 'child_process';
import path from 'path';
import readline from 'readline';
import { AskCommand } from './ask.mjs';
import { BlockType } from './blocks.mjs';
import { fetchMascotImage } from './images.mjs';
import { localImages, markdownImages, parseMarkdown } from './markdown.mjs';

/**
 * Khung AIVIN bên trong File Explorer, phía daemon: chạy cửa sổ (explorerPanelSource.mjs) khi chủ máy bật, chép cho nó mọi lệnh chat của chat riêng của khung —
 * cuộc trò chuyện riêng của khung (không chung phiên với ô hỏi của linh vật). Giữ bản chép (dòng theo id, nút, bận) cả khi khung đang tắt: bật lên là thấy hội thoại đang dở.
 */
export const EXPLORER_PANEL_SCRIPT = 'explorer.ps1';
const KEEP_ROWS = 40;
const MAX_RESTARTS = 3;
const MIRRORED = new Set([AskCommand.CHAT, AskCommand.BUSY, AskCommand.STATUS, AskCommand.CHOICES, AskCommand.CLEAR]);

/** Sự kiện `ask` của khung → `{ text, window, place: { folder, files } }`; dữ liệu sai dạng bị bỏ. */
export function panelAsk(msg, maxFiles) {
  if (typeof msg?.text !== 'string' || !msg.text.trim()) return null;
  const folder = typeof msg.folder === 'string' && msg.folder ? msg.folder : null;
  // PowerShell 5.1 có thể gửi mảng một phần tử thành chuỗi.
  const files = [msg.files].flat().filter((f) => typeof f === 'string' && f).slice(0, maxFiles);
  return { text: msg.text, window: msg.window, place: { folder, files } };
}

/** Khung đủ chỗ hiện trọn: dùng nguyên văn thay bản rút gọn; nút mở chỉ còn khi chữ thật sự bị rút mà không có nguyên văn. */
function wholeRow({ url, full, more, ...msg }) {
  if (full) return { ...msg, text: full };
  return { ...msg, ...(more && url ? { url } : {}) };
}

/** Dòng của Aivin: chữ tách sẵn theo markdown + khối ảnh cho ảnh viết trong chữ (ảnh mạng chờ tải) và ảnh trên máy được nhắc tới. */
function richRow(source) {
  if (source.role !== 'assistant' || source.remove || typeof source.text !== 'string') return source;
  const msg = wholeRow(source);
  const blocks = Array.isArray(msg.blocks) ? msg.blocks : [];
  const shown = new Set(blocks.map((b) => b.url));
  const images = [
    ...markdownImages(msg.text).filter((i) => !shown.has(i.url)).map((i) => ({ type: BlockType.IMAGE, url: i.url, caption: i.caption, open_text: i.caption || i.url })),
    ...localImages(msg.text).map((file) => ({ type: BlockType.IMAGE, done: true, file, caption: path.basename(file) })),
  ];
  return { ...msg, md: parseMarkdown(msg.text), ...(images.length ? { blocks: [...blocks, ...images] } : {}) };
}

export function createExplorerPanel({ home, env = process.env, spawnImpl = spawn, onEvent, say = () => {}, loadImage = (url) => fetchMascotImage(url), suggest = async () => null }) {
  let child = null;
  let ready = false;
  let on = false;
  let restarts = 0;
  const rows = new Map();
  let choices = null;
  let busy = null;

  const write = (msg) => {
    try { child?.stdin?.write(`${JSON.stringify(msg)}\n`); } catch { /* khung vừa đóng */ }
  };

  function remember(msg) {
    if (msg.t === AskCommand.CLEAR) { rows.clear(); choices = null; return; }
    if (msg.t === AskCommand.CHOICES) choices = msg;
    if (msg.t === AskCommand.BUSY) busy = msg;
    if (msg.t !== AskCommand.CHAT) return;
    const id = String(msg.id || '');
    if (msg.remove) return void rows.delete(id);
    rows.set(id, msg);
    while (rows.size > KEEP_ROWS) rows.delete(rows.keys().next().value);
  }

  function start() {
    if (!on || child) return;
    let c;
    try {
      const dir = home();
      c = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, EXPLORER_PANEL_SCRIPT)], {
        env: { ...env, AIVIN_MASCOT_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch {
      return;
    }
    child = c;
    ready = false;
    let stderr = '';
    c.stderr?.setEncoding?.('utf8');
    c.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    c.stdin?.on('error', () => { /* khung đã đóng */ });
    readline.createInterface({ input: c.stdout }).on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.t === 'ready') {
        ready = true;
        for (const row of rows.values()) write(row);
        if (choices) write(choices);
        if (busy) write(busy);
        return;
      }
      if (msg.t === 'selection') return void sendSuggestions(msg);
      onEvent(msg);
    });
    c.on('error', () => { /* xử lý ở close */ });
    c.on('close', () => {
      if (child === c) { child = null; ready = false; }
      if (!on) return;
      if (restarts++ >= MAX_RESTARTS) return void say(`(explorer panel: ${stderr.trim().split(/\r?\n/).pop() || 'window could not start'})`);
      start();
    });
  }

  /** Khung báo tệp đang chọn → gợi ý theo nội dung; `key` để khung bỏ câu trả lời của lựa chọn cũ. */
  function sendSuggestions({ key, files }) {
    const list = [files].flat().filter((f) => typeof f === 'string' && f);
    void Promise.resolve(suggest(list)).catch(() => null).then((items) => {
      if (items?.length && ready) write({ t: 'suggestions', key, items });
    });
  }

  function stop() {
    const c = child;
    child = null;
    ready = false;
    if (!c) return;
    try { c.stdin?.end(); } catch { /* đã đóng — khung tự thoát khi stdin đóng */ }
  }

  function show(msg) {
    remember(msg);
    if (ready) write(msg);
    if (msg.md) loadImages(msg);
  }

  /** Ảnh mạng trong markdown: tải xong thì vẽ lại đúng dòng đó (nếu dòng còn nguyên). */
  function loadImages(msg) {
    const waiting = (msg.blocks || []).filter((b) => b.type === BlockType.IMAGE && !b.done && markdownImages(msg.text).some((i) => i.url === b.url));
    if (!waiting.length) return;
    void Promise.all(waiting.map((b) => Promise.resolve(loadImage(b.url)).catch(() => null))).then((files) => {
      const id = String(msg.id || '');
      if (rows.get(id) !== msg) return;
      const done = { ...msg, blocks: msg.blocks.map((b) => (waiting.includes(b) ? { ...b, done: true, ...(files[waiting.indexOf(b)] ? { file: files[waiting.indexOf(b)] } : {}) } : b)) };
      rows.set(id, done);
      if (ready) write(done);
    });
  }

  return {
    set(next) {
      if (on === !!next) return;
      on = !!next;
      restarts = 0;
      if (on) start(); else stop();
    },
    chat(msg) {
      if (!MIRRORED.has(msg?.t)) return;
      show(msg.t === AskCommand.CHAT ? richRow(msg) : msg);
    },
    close() { on = false; stop(); },
    get on() { return on; },
  };
}
