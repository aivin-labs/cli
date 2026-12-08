import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

/**
 * Chạy THẬT với Word / Excel trên tệp tạm (mở bản ẩn riêng). Mặc định bỏ qua: đặt AIVIN_OFFICE_LIVE=1 trên máy Windows có Office.
 */
process.env.AIVIN_REMOTE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aivin-remote-home-'));
const live = process.platform === 'win32' && process.env.AIVIN_OFFICE_LIVE === '1';
const { buildOfficeTools } = await import('../bin/lib/remote/office/index.mjs');
const { createWindowsHost } = await import('../bin/lib/remote/gui/windowsHost.mjs');
const { createUndoStore } = await import('../bin/lib/remote/undoStore.mjs');

/** Từng đoạn của .docx: [kiểu đoạn, chữ] — word.read không cho biết kiểu. */
function styledParagraphs(file) {
  const xml = execFileSync(path.join(process.env.WINDIR || 'C:/Windows', 'System32', 'tar.exe'), ['-xOf', file, 'word/document.xml'], { encoding: 'utf8' });
  return (xml.match(/<w:p[ >].*?<\/w:p>/gs) || []).map((p) => [
    /<w:pStyle w:val="([^"]+)"/.exec(p)?.[1] || '',
    [...p.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join(''),
  ]);
}

/** Ảnh BMP đặc một màu, đủ để Word chèn. */
function bmp(width, height) {
  const row = Math.ceil((width * 3) / 4) * 4;
  const buf = Buffer.alloc(54 + row * height, 0x80);
  buf.fill(0, 0, 54);
  buf.write('BM', 0);
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  return buf;
}

test('Word + Excel thật: chèn giữa bài, định dạng, ảnh, không lưu khi hỏng, hoàn tác trả bản cũ', { skip: !live, timeout: 240_000 }, async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'office-live-')));
  const host = createWindowsHost();
  const undo = createUndoStore({ dir: path.join(root, '.undo') });
  const env = { roots: [root], undo };
  const tools = Object.fromEntries(buildOfficeTools(host, ['excel', 'word']).map((t) => [t.name, t]));
  const edit = (args) => tools['office.word.edit'].handler(args, {}, env);
  const read = async (p) => (await tools['office.word.read'].handler({ path: p }, {}, env)).text.replace(/\n+$/, '').split('\n');
  try {
    fs.writeFileSync(path.join(root, 'logo.bmp'), bmp(1600, 400));
    const made = await edit({ path: 'a.docx', create: true, append: 'Hop dong\nDieu 1. Pham vi\nBen B giao hang.\nDieu 2. Gia\nGia 2025.', undo_group: 'seed' });
    assert.equal(made.saved, true);
    assert.deepEqual(await read('a.docx'), ['Hop dong', 'Dieu 1. Pham vi', 'Ben B giao hang.', 'Dieu 2. Gia', 'Gia 2025.']);

    const head = await edit({ path: 'a.docx', format_text: 'Dieu 1. Pham vi', style: 'heading1', undo_group: 'g1' });
    assert.equal(head.formatted, 1);
    const styleOf = (text) => styledParagraphs(path.join(root, 'a.docx')).find(([, t]) => t === text)?.[0];
    assert.equal(styleOf('Dieu 1. Pham vi'), 'Heading1');

    const mid = await edit({ path: 'a.docx', insert: 'Muc moi A\nMuc moi B', insert_after: 'Dieu 1. Pham vi', format: { bold: true, color: '#FF0000' }, undo_group: 'g1' });
    assert.equal(mid.previous_version_kept, true);
    assert.deepEqual(await read('a.docx'), ['Hop dong', 'Dieu 1. Pham vi', 'Muc moi A', 'Muc moi B', 'Ben B giao hang.', 'Dieu 2. Gia', 'Gia 2025.']);

    // Chèn sát tiêu đề: tiêu đề giữ nguyên, đoạn mới là chữ thường.
    assert.equal(styleOf('Dieu 1. Pham vi'), 'Heading1');
    assert.equal(styleOf('Muc moi A'), '');
    await edit({ path: 'a.docx', insert: 'Truoc dieu 1', insert_before: 'Dieu 1. Pham vi', undo_group: 'g1' });
    assert.equal(styleOf('Dieu 1. Pham vi'), 'Heading1');
    assert.equal(styleOf('Truoc dieu 1'), '');
    await edit({ path: 'a.docx', insert: 'Truoc dieu 2', insert_before: 'Dieu 2. Gia', undo_group: 'g1' });
    await edit({ path: 'a.docx', insert: 'Dau trang', insert_before: 'Hop dong', undo_group: 'g1' });
    await edit({ path: 'a.docx', insert: 'Cuoi trang', insert_after: 'Gia 2025.', undo_group: 'g1' });
    assert.deepEqual(await read('a.docx'), ['Dau trang', 'Hop dong', 'Truoc dieu 1', 'Dieu 1. Pham vi', 'Muc moi A', 'Muc moi B', 'Ben B giao hang.', 'Truoc dieu 2', 'Dieu 2. Gia', 'Gia 2025.', 'Cuoi trang']);

    const replaced = await edit({ path: 'a.docx', find: '2025', replace: '2025-2026', undo_group: 'g1' });
    assert.equal(replaced.replaced, 1);
    const multi = await edit({ path: 'a.docx', find: 'Cuoi trang', replace: 'Ky ten\nBen A ^ Ben B', undo_group: 'g1' });
    assert.equal(multi.replaced, 1);
    assert.deepEqual((await read('a.docx')).slice(-3), ['Gia 2025-2026.', 'Ky ten', 'Ben A ^ Ben B']);

    // Không thấy chỗ chèn → không sửa gì (kể cả phần thay chữ đi cùng).
    const before = await read('a.docx');
    const stamp = fs.statSync(path.join(root, 'a.docx')).mtimeMs;
    await assert.rejects(edit({ path: 'a.docx', find: 'Ky ten', replace: 'X', insert: 'Y', insert_after: 'khong co dong nay', undo_group: 'g2' }), (e) => e.code === 'NOT_FOUND');
    await assert.rejects(edit({ path: 'a.docx', format_text: 'khong co', format: { bold: true }, undo_group: 'g2' }), (e) => e.code === 'NOT_FOUND');
    assert.deepEqual(await read('a.docx'), before);
    assert.equal(fs.statSync(path.join(root, 'a.docx')).mtimeMs, stamp);
    assert.equal(undo.history().some((g) => g.group === 'g2'), false);
    await assert.rejects(edit({ path: 'moi.docx', create: true, insert: 'Y', insert_after: 'z' }), (e) => e.code === 'NOT_FOUND');
    assert.equal(fs.existsSync(path.join(root, 'moi.docx')), false);

    const size = fs.statSync(path.join(root, 'a.docx')).size;
    const pic = await edit({ path: 'a.docx', image_path: 'logo.bmp', insert_after: 'Hop dong', format: { align: 'center' }, undo_group: 'g3' });
    assert.equal(pic.image_inserted, true);
    const end = await edit({ path: 'a.docx', append: 'Hinh dinh kem', image_path: 'logo.bmp', image_width_cm: 3, style: 'bullet', undo_group: 'g3' });
    assert.equal(end.image_inserted, true);
    assert.ok(fs.statSync(path.join(root, 'a.docx')).size > size);
    const withPic = await read('a.docx');
    assert.equal(withPic[1], 'Hop dong');
    assert.equal(withPic.at(-2), 'Hinh dinh kem');

    // Excel: ghi, hỏng giữa chừng không lưu, hoàn tác.
    const write = (args) => tools['office.excel.write'].handler(args, {}, env);
    await write({ path: 'b.xlsx', create: true, cells: { A1: 'cu' }, undo_group: 'seed' });
    const wrote = await write({ path: 'b.xlsx', cells: { A1: 'moi' }, undo_group: 'x1' });
    assert.equal(wrote.previous_version_kept, true);
    await assert.rejects(write({ path: 'b.xlsx', cells: { A1: 'hong' }, sheet: 'KhongCo', undo_group: 'x2' }));
    const cell = async () => (await tools['office.excel.read'].handler({ path: 'b.xlsx', range: 'A1' }, {}, env)).rows[0][0];
    assert.equal(await cell(), 'moi');
    await undo.undo('x1', [root]);
    assert.equal(await cell(), 'cu');
    await undo.undo('g3', [root]);
    assert.deepEqual(await read('a.docx'), before);
    await undo.undo('g1', [root]);
    assert.deepEqual(await read('a.docx'), ['Hop dong', 'Dieu 1. Pham vi', 'Ben B giao hang.', 'Dieu 2. Gia', 'Gia 2025.']);
  } finally {
    host.close();
  }
});
