import test from 'node:test';
import assert from 'node:assert/strict';
import { localImages, markdownImages, parseMarkdown } from '../bin/lib/remote/mascot/markdown.mjs';

test('markdown: tiêu đề, đậm lồng, danh sách, khối mã, bảng; snake_case và phép nhân giữ nguyên', () => {
  const parts = parseMarkdown('# A\n- **b _c_**\n```\n**x**\n```\n|a|b|\n|---|---|\n|1|2|\nfile_name_v2 và 2 * 3 * 4');
  assert.deepEqual(parts.map((p) => p.k), ['h', 'li', 'code', 'table', 'p']);
  assert.deepEqual(parts[1].runs, [{ t: 'b ', b: true }, { t: 'c', b: true, i: true }]);
  assert.equal(parts[2].text, '**x**');
  assert.equal(parts[3].rows.length, 2);
  assert.deepEqual(parts[4].runs, [{ t: 'file_name_v2 và 2 * 3 * 4' }]);
});

test('markdown: chỉ link web bấm được; ảnh mạng và ảnh có thật trên máy', () => {
  const [p] = parseMarkdown('[a](https://x.vn/) [b](file:///c)');
  assert.ok(p.runs[0].url);
  assert.equal(p.runs.find((r) => r.t === 'b').url, undefined);
  assert.deepEqual(markdownImages('![m](https://x.vn/a.png)'), [{ url: 'https://x.vn/a.png', caption: 'm' }]);
  const statSync = (f) => { if (!f.includes('có')) throw new Error('none'); return { isFile: () => true, size: 1 }; };
  assert.equal(localImages('Đã lưu: C:/a b/có (Aivin).JPG. Còn C:/mất.png', { statSync }).length, 1);
});
