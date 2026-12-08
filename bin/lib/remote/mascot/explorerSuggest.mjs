import fs from 'fs';
import path from 'path';
import { DEVICE_API_PREFIX } from '../constants.mjs';
import { extractDocText } from '../docText.mjs';
import { isRemotePaused, resolveInRoots } from '../sandbox.mjs';
import { isSecretPath } from '../secretPaths.mjs';

/**
 * Gợi ý theo nội dung tệp đang chọn trong khung AIVIN của File Explorer (BE tính phí cho chủ máy). Chủ máy đã chọn "tự gợi ý khi chọn tệp",
 * nên tệp bấm vào được gửi đi — trừ: tệp chứa khoá / mật khẩu, tệp ngoài thư mục được phép, máy đang tạm dừng. Một tệp: gửi chữ đầu tệp hoặc
 * ảnh; nhiều tệp: chỉ tên. Không đọc được / máy chủ chưa có đường này → null, khung giữ các câu viết sẵn.
 */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS = 3000;
const MAX_FILES = 10;
const MAX_CACHED = 100;
/** Dừng ở một tệp đủ lâu mới gửi: lướt qua danh sách không tốn lượt nào. */
const DWELL_MS = 1200;
const TIMEOUT_MS = 20_000;

/** Tệp được phép gửi → `{ path, stat }`; không thì null. */
async function allowedFile(roots, file) {
  try {
    const real = resolveInRoots(roots, file);
    if (isSecretPath(file) || isSecretPath(real)) return null;
    const stat = await fs.promises.stat(real);
    return stat.isFile() ? { path: real, stat } : null;
  } catch {
    return null;
  }
}

/** Phần thân gửi lên máy chủ; null = không có gì đáng gửi. */
export async function selectionPayload(roots, files) {
  const allowed = (await Promise.all(files.slice(0, MAX_FILES).map((f) => allowedFile(roots, f)))).filter(Boolean);
  if (!allowed.length) return null;
  const names = allowed.map((f) => path.basename(f.path));
  if (files.length > 1) return { names };
  const [{ path: file, stat }] = allowed;
  if (IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase())) {
    if (!stat.size || stat.size > MAX_IMAGE_BYTES) return null;
    return { names, image: (await fs.promises.readFile(file)).toString('base64') };
  }
  const text = await extractDocText(file, stat.size, MAX_TEXT_CHARS);
  return text ? { names, text } : null;
}

export function createExplorerSuggester({
  serverUrl, deviceToken, roots, fetchImpl = fetch, paused = isRemotePaused, dwellMs = DWELL_MS,
}) {
  const cache = new Map();
  let turn = 0;

  async function keyOf(files, lang) {
    const marks = await Promise.all(files.map((f) => fs.promises.stat(f).then((s) => `${f}:${s.mtimeMs}:${s.size}`, () => f)));
    return [lang, ...marks].join('|');
  }

  /** Lựa chọn mới nhất thắng: lượt đang chờ của lựa chọn trước trả null. `files` rỗng = chỉ huỷ lượt chờ. */
  return async function suggest(files, lang) {
    const mine = ++turn;
    if (!files.length || paused()) return null;
    const key = await keyOf(files, lang);
    if (cache.has(key)) return cache.get(key);
    await new Promise((done) => setTimeout(done, dwellMs));
    if (mine !== turn || paused()) return null;
    try {
      const body = await selectionPayload(roots, files);
      if (!body || mine !== turn) return null;
      const res = await fetchImpl(`${String(serverUrl).replace(/\/+$/, '')}${DEVICE_API_PREFIX}/explorer/suggestions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aivin-device-token': deviceToken() },
        body: JSON.stringify({ ...body, lang }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const json = await res.json();
      const items = (json?.data?.suggestions || json?.suggestions || []).filter((s) => typeof s === 'string' && s.trim()).slice(0, 3);
      if (!items.length) return null;
      cache.set(key, items);
      if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
      return items;
    } catch {
      return null;
    }
  };
}
