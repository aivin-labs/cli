import fs from 'fs';
import path from 'path';
import { safeWebUrl } from './safeUrl.mjs';

/**
 * Markdown của câu trả lời → các đoạn đã tách sẵn cho khung trong File Explorer (explorerPanelSource.mjs chỉ việc dựng chữ). Chỉ phần hay gặp
 * trong câu trả lời: tiêu đề, đậm / nghiêng / gạch / mã, danh sách, trích dẫn, khối mã, bảng, link, ảnh. Cú pháp lạ giữ nguyên là chữ.
 */
export const MdKind = Object.freeze({ PARA: 'p', HEADING: 'h', ITEM: 'li', QUOTE: 'quote', CODE: 'code', RULE: 'hr', TABLE: 'table' });
const MAX_PARTS = 200;
const MAX_IMAGES = 6;
const MAX_LOCAL_IMAGE_BYTES = 15 * 1024 * 1024;

const INLINE = /(`[^`\n]+`)|(!?\[[^\]\n]*\]\([^)\s]+\))|(\*\*(?=\S)[^\n]*?\S\*\*)|(__(?=\S)[^\n]*?\S__(?!\w))|(~~[^~\n]+~~)|(\*(?=[^\s*])[^*\n]*?[^\s*]\*)|(?<!\w)(_(?=\S)[^_\n]*?\S_)(?!\w)|(https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?])/g;

/** Một dòng chữ → `[{ t, b?, i?, s?, c?, url? }]`. */
export function inlineRuns(text, style = {}) {
  const out = [];
  const push = (t, extra = {}) => { if (t) out.push({ t, ...style, ...extra }); };
  let last = 0;
  for (const m of String(text).matchAll(INLINE)) {
    push(text.slice(last, m.index));
    last = m.index + m[0].length;
    const [all, code, link, bold, bold2, strike, ital, ital2, bare] = m;
    if (code) push(code.slice(1, -1), { c: true });
    else if (link) {
      const [, label, target] = link.match(/^!?\[([^\]]*)\]\(([^)]+)\)$/);
      const url = safeWebUrl(target);
      push(label || target, url ? { url } : {});
    } else if (bold || bold2) out.push(...inlineRuns(all.slice(2, -2), { ...style, b: true }));
    else if (strike) out.push(...inlineRuns(all.slice(2, -2), { ...style, s: true }));
    else if (ital || ital2) out.push(...inlineRuns(all.slice(1, -1), { ...style, i: true }));
    else if (bare) push(bare, safeWebUrl(bare) ? { url: safeWebUrl(bare) } : {});
  }
  push(String(text).slice(last));
  return out;
}

const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => inlineRuns(c.trim()));
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

export function parseMarkdown(text) {
  const lines = String(text || '').split(/\r?\n/);
  const parts = [];
  for (let i = 0; i < lines.length && parts.length < MAX_PARTS; i++) {
    const line = lines[i];
    let m;
    if (/^\s*```/.test(line)) {
      const body = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i]);
      parts.push({ k: MdKind.CODE, text: body.join('\n') });
    } else if (!line.trim()) continue;
    else if (line.includes('|') && TABLE_RULE.test(lines[i + 1] || '') && lines[i + 1].includes('|')) {
      const rows = [cells(line)];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      i--;
      parts.push({ k: MdKind.TABLE, rows: rows.map((r) => r.map((runs) => ({ runs }))) });
    } else if ((m = line.match(/^\s*(#{1,6})\s+(.*)$/))) parts.push({ k: MdKind.HEADING, level: m[1].length, runs: inlineRuns(m[2]) });
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) parts.push({ k: MdKind.RULE });
    else if ((m = line.match(/^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/))) {
      const mark = /\d/.test(m[2]) ? m[2] : '•';
      parts.push({ k: MdKind.ITEM, depth: Math.min(3, Math.floor(m[1].length / 2)), mark, runs: inlineRuns(m[3]) });
    } else if ((m = line.match(/^\s*>\s?(.*)$/))) parts.push({ k: MdKind.QUOTE, runs: inlineRuns(m[1]) });
    else parts.push({ k: MdKind.PARA, runs: inlineRuns(line) });
  }
  return parts;
}

/** Ảnh trên mạng viết trong markdown (`![chú thích](http…)`): khung tải về rồi vẽ. */
export function markdownImages(text) {
  const found = new Map();
  for (const m of String(text || '').matchAll(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g)) {
    const url = safeWebUrl(m[2]);
    if (url) found.set(url, m[1].trim());
  }
  return [...found].slice(0, MAX_IMAGES).map(([url, caption]) => ({ url, caption }));
}

/** Ảnh trên máy mà câu trả lời nhắc bằng đường dẫn đầy đủ (vd bản vừa sửa, lưu cạnh ảnh gốc) và đang có thật. Ổ mạng bị bỏ qua. */
export function localImages(text, { statSync = fs.statSync } = {}) {
  const found = new Set();
  for (const m of String(text || '').matchAll(/(?<![a-zA-Z])[a-zA-Z]:[\\/][^\r\n"'`<>|*?:]*?\.(?:png|jpe?g|gif|bmp|webp)(?!\w|\.\w)/gi)) {
    try {
      const stat = statSync(m[0]);
      if (stat.isFile() && stat.size <= MAX_LOCAL_IMAGE_BYTES) found.add(path.normalize(m[0]));
    } catch { /* không có tệp này */ }
  }
  return [...found].slice(0, MAX_IMAGES);
}
