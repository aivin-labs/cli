import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { gunzipSync } from 'zlib';
import axios from 'axios';
import { REMOTE_CONFIG_DIR } from '../constants.mjs';

/**
 * Runtime WebRTC native (`@roamhq/wrtc`) cho Desktop Scenecast. Cài qua npm → có sẵn trong node_modules. Bản một tệp (Bun) không mang được
 * thư viện native → lần đầu cần thì tải gói npm đã GHIM (phiên bản + mã băm sha512 lấy từ package-lock), kiểm băm, bung vào
 * `~/.aivin/runtime/wrtc-<bản>/node_modules`, các lần sau nạp từ đó. Tải hỏng / sai băm → không dùng, phiên xem lùi về JPEG.
 */

export const WRTC_VERSION = '0.10.0';

const REGISTRY = 'https://registry.npmjs.org';
const COMMON_PACKAGES = [
  { name: '@roamhq/wrtc', version: WRTC_VERSION, integrity: 'sha512-yFqQQ0EV1ZUHaphh3tmjoxPi2wzhW2vjmzoAVNRRLUjXYd2e1nvwi9TKfE2w4WNvNws/hBkouvOt23Xo9FkXkQ==' },
  { name: 'domexception', version: '4.0.0', integrity: 'sha512-A2is4PLG+eeSfoTMA95/s4pvAoSo2mKtiM5jlHkAVewmiO8ISFTFKZjH7UAM1Atli/OT/7JHOrJRJiMKUZKYBw==' },
  { name: 'webidl-conversions', version: '7.0.0', integrity: 'sha512-VwddBukDzu71offAQR975unBIGqfKZpM+8ZX6ySk8nYhVoo5CYaZyzt3YBvYtRtO+aoGlqxPg/B87NGVZ/fu6g==' },
];
/** Gói native theo nền tảng — Desktop Scenecast hiện chỉ Windows. */
const NATIVE_PACKAGES = {
  'win32-x64': { name: '@roamhq/wrtc-win32-x64', version: WRTC_VERSION, integrity: 'sha512-wEVXMvLrBizdLyrd+Zc7zb7zpwUuHUBXwrdIvI69e3i/AA8YsVYI2xo/sxk6GoQ+o8a14ONc4SStDS35TCjg+w==' },
};
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;
/** Trình diệt virus đang quét tệp vừa ghi thì Windows chặn đổi tên (EPERM, gặp 25/12/2026) — thử lại vài nhịp. */
const RENAME_RETRY_MS = [100, 300, 700, 1500];
/** Bản tải dở bị giết giữa chừng để lại thư mục tạm; quá ngần này thì chắc chắn không còn ai đang ghi. */
const STALE_TMP_MS = 60 * 60 * 1000;

export function runtimeDir(home = REMOTE_CONFIG_DIR) {
  return path.join(home, 'runtime', `wrtc-${WRTC_VERSION}`);
}

export function runtimePackages(triple = `${os.platform()}-${os.arch()}`) {
  const native = NATIVE_PACKAGES[triple];
  return native ? [...COMMON_PACKAGES, native] : null;
}

function tarballUrl({ name, version }) {
  const base = name.split('/').pop();
  return `${REGISTRY}/${name}/-/${base}-${version}.tgz`;
}

export function integrityOk(buf, integrity) {
  const [algo, expected] = String(integrity).split('-');
  if (algo !== 'sha512' || !expected) return false;
  return createHash('sha512').update(buf).digest('base64') === expected;
}

/**
 * Bung tarball npm (ustar, đã gunzip) vào `destDir`: chỉ tệp thường dưới `package/`, bỏ đường dẫn tuyệt đối / `..` (chống ghi ra ngoài).
 */
export function extractNpmTarball(tar, destDir) {
  const root = path.resolve(destDir);
  let offset = 0;
  let longName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start, len) => header.subarray(start, start + len).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = field(345, 155);
    let name = longName || (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = null;
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = body.toString('utf8').replace(/\0.*$/s, ''); continue; }
    if (type !== '0' && type !== '\0') continue;
    name = name.replace(/^package\//, '');
    const target = path.resolve(root, name);
    if (!target.startsWith(root + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
}

async function fetchTarball(pkg, get) {
  const res = await get(tarballUrl(pkg), { responseType: 'arraybuffer', timeout: 120_000, maxContentLength: MAX_TARBALL_BYTES });
  const buf = Buffer.from(res.data);
  if (!integrityOk(buf, pkg.integrity)) throw new Error(`${pkg.name}: sai mã băm`);
  return buf;
}

async function renameWithRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (i >= RENAME_RETRY_MS.length || !['EPERM', 'EACCES', 'EBUSY'].includes(e?.code)) throw e;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS[i]));
    }
  }
}

/** Dọn thư mục tạm của những lần tải bị giết giữa chừng (mỗi cái ~15 MB). */
function cleanStaleTmp(home) {
  const dir = runtimeDir(home);
  const prefix = `${path.basename(dir)}.tmp-`;
  let names = [];
  try { names = fs.readdirSync(path.dirname(dir)); } catch { return; /* chưa từng tải */ }
  for (const name of names.filter((n) => n.startsWith(prefix))) {
    const tmp = path.join(path.dirname(dir), name);
    try { if (Date.now() - fs.statSync(tmp).mtimeMs > STALE_TMP_MS) fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* đang bị giữ — lần sau dọn */ }
  }
}

/** Tải + kiểm + bung mọi gói vào thư mục tạm rồi đổi tên một lần (không để lại bản dở). */
export async function installRuntime({ home = REMOTE_CONFIG_DIR, triple, get = axios.get } = {}) {
  const packages = runtimePackages(triple);
  if (!packages) return false;
  const dir = runtimeDir(home);
  const tmp = `${dir}.tmp-${process.pid}`;
  const isInstalled = () => fs.existsSync(path.join(dir, 'package.json'));
  const replacing = isInstalled();
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    for (const pkg of packages) {
      const tgz = await fetchTarball(pkg, get);
      extractNpmTarball(gunzipSync(tgz), path.join(tmp, 'node_modules', ...pkg.name.split('/')));
    }
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'aivin-wrtc-runtime', private: true }));
    // Tiến trình khác vừa cài xong trong lúc mình tải: dùng bản đó, không xoá thư viện họ đang mở.
    if (!replacing && isInstalled()) {
      fs.rmSync(tmp, { recursive: true, force: true });
      return true;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    await renameWithRetry(tmp, dir);
    return true;
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Bản một tệp (Bun) không đọc `package.json` lúc chạy nên không biết `main`: gói có tệp vào ở `lib/` báo "Cannot find module" dù nằm ngay đó
 * (25/12/2026: mọi máy cài bản một tệp đều tụt xuống JPEG). Đặt thêm `index.js` trỏ tới tệp vào thật. Không bật `autoloadPackageJson` lúc
 * đóng gói: cờ đó cho `package.json` + `node_modules` của thư mục đang đứng chen mã vào CLI.
 */
function addIndexEntries(dir) {
  for (const { name } of runtimePackages() || []) {
    const pkgDir = path.join(dir, 'node_modules', ...name.split('/'));
    const index = path.join(pkgDir, 'index.js');
    if (fs.existsSync(index) || !fs.existsSync(path.join(pkgDir, 'package.json'))) continue;
    const { main } = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    if (main) fs.writeFileSync(index, `module.exports = require(${JSON.stringify(`./${main}`)});\n`);
  }
}

function loadFromDir(dir, log = () => {}) {
  if (!fs.existsSync(path.join(dir, 'package.json'))) return null;
  try {
    addIndexEntries(dir);
    return createRequire(path.join(dir, 'package.json'))('@roamhq/wrtc');
  } catch (e) {
    log(`Không nạp được WebRTC runtime ở ${dir}: ${e?.message || e}`);
    return null;
  }
}

/** Chờ tối đa `ms` cho `promise`; hết hạn thì trả `undefined` (promise vẫn chạy tiếp ở nền). */
function waitUpTo(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Nạp runtime: node_modules → bản đã tải → (chưa có) tải một lần và CHỜ tối đa `installWaitMs` để phiên đang mở vẫn có video ngay;
 * quá hạn / tải hỏng → `null` (phiên chạy JPEG, tải vẫn tiếp tục nền cho phiên sau). `AIVIN_NO_WRTC_DOWNLOAD=1` tắt việc tải.
 */
export function createWebRtcRuntimeLoader({ home = REMOTE_CONFIG_DIR, importNpm = () => import('@roamhq/wrtc'), install = installRuntime, log = () => {}, installWaitMs = 25_000 } = {}) {
  let installing = null;
  return async function loadWebRtcRuntime() {
    // Bản một tệp: Bun đã gói phần JS của wrtc nhưng không có tệp native — lần nhập đầu ném lỗi, lần sau trả module RỖNG (đo 02/11/2026).
    // Chỉ nhận khi thật sự có RTCPeerConnection.
    const npm = await importNpm().catch(() => null);
    const npmRuntime = npm?.RTCPeerConnection ? npm : npm?.default?.RTCPeerConnection ? npm.default : null;
    if (npmRuntime) return npmRuntime;
    cleanStaleTmp(home);
    const cached = loadFromDir(runtimeDir(home), log);
    if (cached) return cached;
    if (process.env.AIVIN_NO_WRTC_DOWNLOAD === '1' || !runtimePackages()) return null;
    installing ||= install({ home })
      .then((ok) => { if (ok) log('WebRTC runtime đã tải xong'); return ok; })
      .catch((e) => { log(`Không tải được WebRTC runtime: ${e?.message || e} — xem màn hình dùng ảnh JPEG`); installing = null; return false; });
    const installed = await waitUpTo(installing, installWaitMs);
    if (installed) return loadFromDir(runtimeDir(home), log);
    if (installed === undefined) log(`WebRTC runtime chưa tải xong sau ${installWaitMs} ms — phiên này dùng ảnh JPEG`);
    return null;
  };
}
