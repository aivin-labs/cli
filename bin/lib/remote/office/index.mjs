import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { DeviceErrorCode, ToolGroup } from '../constants.mjs';
import { DeviceToolError, resolveInRoots } from '../sandbox.mjs';

/**
 * Đầu nối Office (28/10/2026): máy Windows có Excel / Word / Outlook thì tự bật công cụ `office.*` — người dùng không cài, không cấu hình
 * gì. Làm việc qua API của ứng dụng (COM, trong tiến trình host của gui/) thay vì bấm giao diện: nhanh, chính xác, chạy nền (tệp chưa mở thì
 * mở bằng bản Excel / Word ẩn). Đường dẫn tệp và tệp đính kèm luôn trong vùng được phép của máy.
 */

const PROG_IDS = { excel: 'Excel.Application', word: 'Word.Application', outlook: 'Outlook.Application' };
const EXCEL_EXT = /\.(xlsx|xlsm|xlsb|xls|csv)$/i;
const WORD_EXT = /\.(docx|docm|doc|rtf)$/i;
const PICTURE_EXT = /\.(png|jpe?g|gif|bmp|tiff?)$/i;
/** Word tìm được tối đa 255 ký tự một lần. */
const WORD_FIND_MAX = 255;
/** Kiểu đoạn → mã kiểu dựng sẵn của Word (không phụ thuộc ngôn ngữ giao diện Word). */
const WORD_STYLES = { heading1: -2, heading2: -3, heading3: -4, title: -63, normal: -1, bullet: -49, number: -50 };
const WORD_ALIGN = { left: 0, center: 1, right: 2, justify: 3 };
const MAX_FONT_SIZE = 400;
const MAX_PICTURE_CM = 100;
const MAX_ATTACHMENTS = 10;

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required });

/** Ứng dụng Office có trên máy (ProgID COM đăng ký trong registry). Không phải Windows / máy tính tổ chức → không có. */
export function detectOfficeApps({ multiUser = false, platform = process.platform, query = regHasKey } = {}) {
  if (multiUser || platform !== 'win32') return [];
  return Object.entries(PROG_IDS).filter(([, progId]) => query(`HKCR\\${progId}\\CLSID`)).map(([app]) => app);
}

function regHasKey(key) {
  try { return spawnSync('reg', ['query', key], { windowsHide: true, timeout: 5000 }).status === 0; } catch { return false; }
}

function officePath(env, value, ext, kind) {
  if (!value) throw new DeviceToolError(DeviceErrorCode.INVALID_ARGS, 'Missing argument: path');
  const abs = resolveInRoots(env.roots, String(value));
  if (!ext.test(abs)) throw new DeviceToolError(DeviceErrorCode.INVALID_ARGS, `Not a ${kind} file: ${path.basename(abs)}`);
  return abs;
}

function attachments(env, list) {
  const files = Array.isArray(list) ? list.slice(0, MAX_ATTACHMENTS + 1) : [];
  if (files.length > MAX_ATTACHMENTS) throw new DeviceToolError(DeviceErrorCode.INVALID_ARGS, `At most ${MAX_ATTACHMENTS} attachments`);
  return files.map((f) => resolveInRoots(env.roots, String(f)));
}

/**
 * `save` chỉ chuyển khi nêu rõ (true / false); không nêu → host quyết theo ai mở tệp (02/11/2026): tệp AI tự mở thì lưu, tệp người dùng đang
 * mở thì KHÔNG lưu (lưu = lưu luôn thay đổi dở của người dùng).
 */
const saveArg = (v) => (typeof v === 'boolean' ? v : undefined);

const statOf = (abs) => fs.promises.stat(abs).catch(() => null);
const changed = (a, b) => !a !== !b || (!!a && (a.mtimeMs !== b.mtimeMs || a.size !== b.size));
const fileLock = (a, e) => [resolveInRoots(e.roots, String(a.path || ''))];

/**
 * Giữ bản cũ trước khi Office sửa tệp (08/12/2026) để `fs.undo` trả lại được, như fs.write. Bản cũ là bản trên đĩa (không gồm chỉnh sửa
 * người dùng đang để dở trong cửa sổ Office). Lỗi mà tệp trên đĩa không đổi → không ghi nhật ký; huỷ giữa chừng (Office có thể vẫn đang
 * lưu) → vẫn ghi.
 */
async function keepingPrevious(env, args, ctx, abs, run) {
  const tx = env.undo?.begin(args.undo_group, 'office');
  if (!tx) return run();
  const before = await statOf(abs);
  const kept = before ? await tx.backupFile(abs).catch(() => false) : false;
  let done = false;
  try {
    const res = await run();
    done = true;
    return before ? { ...res, previous_version_kept: kept } : res;
  } finally {
    const after = await statOf(abs);
    if (done || ctx?.signal?.aborted || changed(before, after)) {
      if (!before && after) tx.created(abs);
      tx.commit();
    }
  }
}

const invalid = (message) => new DeviceToolError(DeviceErrorCode.INVALID_ARGS, message);
const given = (v) => (typeof v === 'string' && v !== '' ? v : undefined);
/** Word ngắt đoạn bằng CR. */
const paragraphs = (v) => (typeof v === 'string' ? v.replace(/\r\n|\n/g, '\r') : undefined);

/** Chữ dùng để tìm trong Word (mốc chèn, chữ cần định dạng): một dòng, tối đa 255 ký tự. */
function searchText(a, key) {
  const v = given(a[key]);
  if (v === undefined) return undefined;
  if (/[\r\n]/.test(v)) throw invalid(`${key} must be a single line of text from the document`);
  if (v.length > WORD_FIND_MAX) throw invalid(`${key} is too long (max ${WORD_FIND_MAX} characters): use a shorter distinctive part`);
  return v;
}

function onOff(f, key, out) {
  if (f[key] === undefined || f[key] === null) return;
  if (typeof f[key] !== 'boolean') throw invalid(`format.${key} must be true or false`);
  out[key] = f[key];
}

/** `format` người dùng đưa → giá trị Word hiểu (màu theo BGR). Rỗng → không có. */
function wordFormat(f) {
  if (f === undefined || f === null) return undefined;
  if (typeof f !== 'object' || Array.isArray(f)) throw invalid('format must be an object');
  const out = {};
  onOff(f, 'bold', out);
  onOff(f, 'italic', out);
  onOff(f, 'underline', out);
  if (f.size !== undefined && f.size !== null) {
    const size = Number(f.size);
    if (!(size >= 1 && size <= MAX_FONT_SIZE)) throw invalid(`format.size must be 1..${MAX_FONT_SIZE}`);
    out.size = size;
  }
  if (given(f.color)) {
    const hex = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(f.color);
    if (!hex) throw invalid('format.color must look like "#1F4E79"');
    out.color = parseInt(hex[3] + hex[2] + hex[1], 16);
  }
  if (given(f.align)) {
    if (!Object.hasOwn(WORD_ALIGN, f.align)) throw invalid(`format.align must be one of: ${Object.keys(WORD_ALIGN).join(', ')}`);
    out.align = WORD_ALIGN[f.align];
  }
  return Object.keys(out).length ? out : undefined;
}

function wordStyle(value) {
  if (!given(value)) return undefined;
  if (!Object.hasOwn(WORD_STYLES, value)) throw invalid(`style must be one of: ${Object.keys(WORD_STYLES).join(', ')}`);
  return WORD_STYLES[value];
}

function picture(env, value) {
  if (!given(value)) return undefined;
  const abs = officePath(env, value, PICTURE_EXT, 'picture');
  if (!fs.existsSync(abs)) throw new DeviceToolError(DeviceErrorCode.NOT_FOUND, `Picture not found: ${path.basename(abs)}`);
  return abs;
}

/** Kiểm trọn yêu cầu sửa Word TRƯỚC khi mở Word: sai / thiếu thì không đụng tới tệp. */
function wordEditArgs(env, a) {
  const find = given(a.find);
  if (find && typeof a.replace !== 'string') throw invalid('find needs replace (use "" to delete the text)');
  if (!find && given(a.replace)) throw invalid('replace needs find');
  if (find && find.length > WORD_FIND_MAX) throw invalid(`find is too long (max ${WORD_FIND_MAX} characters): replace a shorter part`);
  const insert = paragraphs(given(a.insert));
  const append = paragraphs(given(a.append));
  const after = searchText(a, 'insert_after');
  const before = searchText(a, 'insert_before');
  const formatText = searchText(a, 'format_text');
  const image = picture(env, a.image_path);
  const format = wordFormat(a.format);
  const style = wordStyle(a.style);
  if (after && before) throw invalid('Give insert_after or insert_before, not both');
  if (insert && !after && !before) throw invalid('insert needs insert_after or insert_before (use append to add at the end)');
  if ((after || before) && !insert && !image) throw invalid('insert_after / insert_before needs insert or image_path');
  const styling = format !== undefined || style !== undefined;
  if (formatText && !styling) throw invalid('format_text needs format or style');
  if (styling && !formatText && !insert && !append && !image) throw invalid('format / style needs format_text, insert, append or image_path');
  if (!find && !insert && !append && !image && !formatText) throw invalid('Nothing to do: give find + replace, insert, append, image_path or format_text');
  const width = a.image_width_cm === undefined || a.image_width_cm === null ? undefined : Number(a.image_width_cm);
  if (width !== undefined && !(width > 0 && width <= MAX_PICTURE_CM)) throw invalid(`image_width_cm must be between 0 and ${MAX_PICTURE_CM}`);
  return {
    find, replace: find ? paragraphs(a.replace) : undefined, append, insert, insert_after: after, insert_before: before,
    image_path: image, image_width_cm: width, format_text: formatText, format, style,
  };
}

/** Công cụ Office cho danh mục của Planner — chỉ các ứng dụng máy có. */
export function buildOfficeTools(host, apps) {
  const call = (op, args, ctx) => host.call('office', { ...args, op }, ctx);
  const tools = [];
  if (apps.includes('excel')) {
    tools.push(
      { name: 'office.excel.read', group: ToolGroup.OFFICE, read_only: true,
        handler: async (a, c, e) => call('excel.read', { path: officePath(e, a.path, EXCEL_EXT, 'Excel'), sheet: a.sheet, range: a.range, formulas: !!a.formulas }, c),
        description: 'Read cells of an Excel workbook through Excel itself (exact values, every sheet name; works on a workbook the user has open). Default: the used range of the active sheet.',
        input_schema: schema({ path: str('workbook path'), sheet: str('sheet name, default the active sheet'), range: str('e.g. "A1:D20", default the used range'), formulas: bool('also return formulas') }, ['path']) },
      { name: 'office.excel.write', group: ToolGroup.OFFICE, lockKeys: fileLock,
        handler: async (a, c, e) => {
          const abs = officePath(e, a.path, EXCEL_EXT, 'Excel');
          return keepingPrevious(e, a, c, abs, () => call('excel.write', { path: abs, sheet: a.sheet, cells: a.cells, range: a.range, values: a.values, create: !!a.create, save: saveArg(a.save), force_save: a.force_save === true, formula: a.formula === true }, c));
        },
        description: 'Write cells through Excel: cells {"B2": value} and/or range (top-left cell) + values (rows). Keeps formatting. Text starting with = + - @ is written as plain text unless formula is true (then "=..." becomes a formula). A workbook the AI opened is saved by default; a workbook the user already has open is edited in place and NOT saved unless save is true (result unsaved=true: tell the user to review and save). Returns the displayed text of written cells. The previous version of the file is kept (fs.undo restores it).',
        input_schema: schema({ path: str('workbook path'), sheet: str('sheet name'), cells: { type: 'object', description: '{"A1": value, "C3": "=SUM(A1:A2)" with formula true}' }, range: str('top-left cell for values, e.g. "A2"'), values: { type: 'array', description: 'rows of values', items: { type: 'array' } }, create: bool('create the workbook if missing'), formula: bool('write "=..." text as formulas (only when the user wants formulas)'), force_save: bool('save even though the open file already had unsaved changes - only after the user confirms'), save: bool('save after writing: default true for a file the AI opens, false for a workbook the user has open (true also saves the user\'s own unsaved edits)') }, ['path']) },
    );
  }
  if (apps.includes('word')) {
    tools.push(
      { name: 'office.word.read', group: ToolGroup.OFFICE, read_only: true,
        handler: async (a, c, e) => call('word.read', { path: officePath(e, a.path, WORD_EXT, 'Word'), max_chars: a.max_chars }, c),
        description: 'Read the full text of a Word document through Word (also .doc/.rtf; works on a document the user has open).',
        input_schema: schema({ path: str('document path'), max_chars: num('default 20000') }, ['path']) },
      { name: 'office.word.edit', group: ToolGroup.OFFICE, lockKeys: fileLock,
        handler: async (a, c, e) => {
          const abs = officePath(e, a.path, WORD_EXT, 'Word');
          const edit = wordEditArgs(e, a);
          return keepingPrevious(e, a, c, abs, () => call('word.edit', { path: abs, ...edit, create: !!a.create, save: saveArg(a.save), force_save: a.force_save === true }, c));
        },
        description: 'Edit a Word document through Word, keeping its formatting. Any of: replace every occurrence of find with replace; insert new paragraph(s) in the middle with insert + insert_after / insert_before (a line already in the document); append paragraph(s) at the end; put a picture from this computer (image_path) next to that line or at the end; apply style / format to the new text, or to every occurrence of format_text. A document the AI opened is saved by default; a document the user already has open is edited in place and NOT saved unless save is true (result unsaved=true). If any part fails, nothing is saved. The previous version of the file is kept (fs.undo restores it).',
        input_schema: schema({
          path: str('document path'), find: str('exact text to replace (max 255 characters)'), replace: str('replacement text, "" deletes'),
          insert: str('new paragraph(s) to put next to insert_after / insert_before; line breaks start new paragraphs'),
          insert_after: str('one line of text already in the document; insert goes after its paragraph'),
          insert_before: str('one line of text already in the document; insert goes before its paragraph'),
          append: str('paragraph(s) to add at the end'), image_path: str('picture file to insert (png, jpg, gif, bmp, tif)'),
          image_width_cm: num('picture width in cm, never wider than the page text'),
          style: { type: 'string', enum: Object.keys(WORD_STYLES), description: 'paragraph style for the new text or for format_text' },
          format: { type: 'object', description: 'for the new text or for format_text', properties: { bold: bool('bold'), italic: bool('italic'), underline: bool('underline'), size: num('font size in points'), color: str('"#RRGGBB"'), align: { type: 'string', enum: Object.keys(WORD_ALIGN) } } },
          format_text: str('text already in the document to restyle (every occurrence)'),
          create: bool('create the document if missing'), force_save: bool('save even though the open file already had unsaved changes - only after the user confirms'), save: bool('default true for a file the AI opens, false for a document the user has open'),
        }, ['path']) },
    );
  }
  if (apps.includes('outlook')) {
    tools.push(
      { name: 'office.outlook.list', group: ToolGroup.OFFICE, read_only: true,
        handler: async (a, c) => call('outlook.list', { folder: a.folder, limit: a.limit, unread_only: !!a.unread_only, preview_chars: a.preview_chars }, c),
        description: "Newest emails in the user's Outlook (inbox or sent): subject, sender, time, unread, start of the body.",
        input_schema: schema({ folder: str('inbox | sent (default inbox)'), limit: num('default 20, max 100'), unread_only: bool('only unread'), preview_chars: num('body preview length, default 300') }) },
      { name: 'office.outlook.draft', group: ToolGroup.OFFICE,
        handler: async (a, c, e) => call('outlook.compose', { to: a.to, cc: a.cc, subject: a.subject, body: a.body, attachments: attachments(e, a.attachments), send: false }, c),
        description: "Create an email in Outlook's Drafts (not sent) with optional attachments from this computer.",
        input_schema: schema({ to: str('recipients, ; separated'), cc: str('cc'), subject: str('subject'), body: str('plain text body'), attachments: { type: 'array', items: { type: 'string' }, description: 'file paths' } }, ['to', 'subject']) },
      { name: 'office.outlook.send', group: ToolGroup.OFFICE,
        handler: async (a, c, e) => call('outlook.compose', { to: a.to, cc: a.cc, subject: a.subject, body: a.body, attachments: attachments(e, a.attachments), send: true }, c),
        description: 'Send an email from the user\'s Outlook now. Use only when the user asked to send; otherwise office.outlook.draft.',
        input_schema: schema({ to: str('recipients, ; separated'), cc: str('cc'), subject: str('subject'), body: str('plain text body'), attachments: { type: 'array', items: { type: 'string' }, description: 'file paths' } }, ['to', 'subject']) },
    );
  }
  return tools;
}
