import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { runtimeDir, runtimePackages } from '../bin/lib/remote/desktop/webrtcRuntime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bun = path.join(root, 'node_modules', 'bun', 'bin', 'bun.exe');

function writePackage(home, name, files) {
  const dir = path.join(runtimeDir(home), 'node_modules', ...name.split('/'));
  for (const [file, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), body);
  }
}

// Bản một tệp không đọc package.json lúc chạy (Bun, `autoloadPackageJson` mặc định tắt) nên không biết `main`: 25/12/2026 máy cài bằng
// bản một tệp chưa lần nào nạp được WebRTC, phiên nào cũng tải lại rồi tụt xuống JPEG. Chạy Node / Bun thường thì không lộ lỗi.
test('bản một tệp: nạp được runtime đã tải, kể cả gói phụ có tệp vào nằm trong lib/', { skip: !fs.existsSync(bun) || !runtimePackages(), timeout: 120_000 }, () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aivin-rt-bin-'));
  try {
    const home = path.join(work, 'home');
    fs.mkdirSync(runtimeDir(home), { recursive: true });
    fs.writeFileSync(path.join(runtimeDir(home), 'package.json'), '{}');
    // Cùng bố cục với gói thật: @roamhq/wrtc và webidl-conversions vào từ lib/index.js, domexception vào từ index.js.
    writePackage(home, '@roamhq/wrtc', {
      'package.json': '{"name":"@roamhq/wrtc","main":"lib/index.js"}',
      'lib/index.js': 'exports.RTCPeerConnection = class {}; exports.dom = require("domexception");',
    });
    writePackage(home, 'domexception', { 'package.json': '{"name":"domexception","main":"index.js"}', 'index.js': 'module.exports = require("webidl-conversions");' });
    writePackage(home, 'webidl-conversions', { 'package.json': '{"name":"webidl-conversions","main":"lib/index.js"}', 'lib/index.js': 'module.exports = "deep";' });

    const entry = path.join(work, 'entry.mjs');
    fs.writeFileSync(entry, `
      import { createWebRtcRuntimeLoader } from ${JSON.stringify(path.join(root, 'bin/lib/remote/desktop/webrtcRuntime.mjs'))};
      const logs = [];
      let installs = 0;
      const rt = await createWebRtcRuntimeLoader({
        home: process.argv[2], importNpm: async () => ({ default: {} }), install: async () => { installs++; return false; }, log: (t) => logs.push(t),
      })();
      console.log(JSON.stringify({ peer: typeof rt?.RTCPeerConnection, dom: rt?.dom, installs, logs }));
    `);
    const exe = path.join(work, 'probe.exe');
    execFileSync(bun, ['build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', entry, '--outfile', exe], { stdio: 'pipe' });
    const env = { ...process.env };
    delete env.AIVIN_NO_WRTC_DOWNLOAD;
    const out = JSON.parse(execFileSync(exe, [home], { encoding: 'utf8', cwd: work, env }));
    assert.deepEqual(out, { peer: 'function', dom: 'deep', installs: 0, logs: [] });
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
});
