import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { createHash, randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { REMOTE_CONFIG_DIR } from '../constants.mjs';
import { DESKTOP_CAST_CSHARP, DESKTOP_CAST_PS1 } from './desktopCastSource.mjs';

/**
 * Trả bộ con trỏ chuẩn của Windows (SPI_SETCURSORS). Tiến trình điều khiển ẩn con trỏ trên máy trong lúc người xem thao tác
 * (SystemCursorHider) và tự trả khi dừng; lệnh này là lưới cuối khi tiến trình đó chết lúc con trỏ còn ẩn (12/11/2026).
 */
export const RESTORE_SYSTEM_CURSORS_PS = "$sig = '[DllImport(\"user32.dll\")] public static extern bool SystemParametersInfo(uint a, uint b, System.IntPtr c, uint d);'; "
  + "$t = Add-Type -MemberDefinition $sig -Name AivinCursorRestore -Namespace Aivin -PassThru; [void]$t::SystemParametersInfo(0x57, 0, [System.IntPtr]::Zero, 0)";

export function restoreSystemCursors(spawnImpl = spawn) {
  try {
    const proc = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RESTORE_SYSTEM_CURSORS_PS], { windowsHide: true, stdio: 'ignore' });
    proc?.on?.('error', () => {});
  } catch {
    // không có powershell: tiến trình điều khiển đầu phiên sau cũng tự trả
  }
}

const CAST_DIR = path.join(REMOTE_CONFIG_DIR, 'desktop-cast');

function hostFiles(dir = CAST_DIR) {
  const hash = createHash('sha256').update(DESKTOP_CAST_CSHARP).update(DESKTOP_CAST_PS1).digest('hex').slice(0, 16);
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, `cast-${hash}.cs`);
  const ps1 = path.join(dir, `cast-${hash}.ps1`);
  if (!fs.existsSync(src)) fs.writeFileSync(src, DESKTOP_CAST_CSHARP);
  if (!fs.existsSync(ps1)) fs.writeFileSync(ps1, DESKTOP_CAST_PS1);
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('cast-') || name.startsWith(`cast-${hash}`)) continue;
    // DLL bản cũ còn bị một tiến trình quay khác giữ (máy đang có phiên của bản CLI trước, tiến trình chưa thoát): Windows từ chối xoá
    // (EPERM). Trước 12/11/2026 lỗi này làm hỏng cả lần mở phiên mới; nay bỏ qua, lần sau dọn.
    try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* đang bị giữ */ }
  }
  return { src, ps1, dll: path.join(dir, `cast-${hash}.dll`) };
}

/** Chờ tiến trình quay tự thoát sau "stop" (nhả phím / nút, thả pipe) trước khi giết. */
export const STOP_GRACE_MS = 3000;

const RAW_HEADER_BYTES = 12;
const MAX_RAW_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * Tách luồng khung thô từ named pipe:
 * - Video: [rộng > 0, cao > 0, độ dài] int32 LE + dữ liệu I420.
 * - Audio: [rộng = -số_kênh < 0, cao = tần_số_lấy_mẫu, độ dài] int32 LE + dữ liệu PCM 16-bit LE.
 * Độ dài vô lý → `onCorrupt` (đóng pipe, không cố đồng bộ lại).
 */
export function createRawFrameReader(onFrame, onCorrupt = () => {}, onAudio = () => {}) {
  const header = Buffer.alloc(RAW_HEADER_BYTES);
  let headerFilled = 0;
  let frame = null;
  let filled = 0;
  return (chunk) => {
    let pos = 0;
    while (pos < chunk.length) {
      if (!frame) {
        const n = chunk.copy(header, headerFilled, pos, pos + RAW_HEADER_BYTES - headerFilled);
        headerFilled += n;
        pos += n;
        if (headerFilled < RAW_HEADER_BYTES) return;
        headerFilled = 0;
        const width = header.readInt32LE(0);
        const height = header.readInt32LE(4);
        const length = header.readInt32LE(8);
        if (width < 0) {
          const channelCount = -width;
          const sampleRate = height;
          const bytesPerFrame = channelCount * 2;
          if ((channelCount !== 1 && channelCount !== 2) || sampleRate < 8000 || sampleRate > 96000 || sampleRate % 100 !== 0 || length <= 0 || length > 192000 || length % bytesPerFrame !== 0) {
            onCorrupt();
            return;
          }
          frame = { audio: true, sampleRate, channelCount, numberOfFrames: length / bytesPerFrame, data: new Uint8Array(length) };
          filled = 0;
        } else {
          if (width <= 0 || height <= 0 || length !== width * height * 1.5 || length > MAX_RAW_FRAME_BYTES) {
            onCorrupt();
            return;
          }
          // Vùng nhớ riêng cho từng khung (bộ mã hoá giữ tham chiếu), chép thẳng từng khúc: khúc pipe 64 KB, ghép dần cả khung ăn luồng chính ~9 ms.
          frame = { width, height, data: new Uint8ClampedArray(length) };
          filled = 0;
        }
      }
      const piece = chunk.subarray(pos, pos + frame.data.length - filled);
      frame.data.set(piece, filled);
      filled += piece.length;
      pos += piece.length;
      if (filled === frame.data.length) {
        const done = frame;
        frame = null;
        if (done.audio) {
          onAudio({
            samples: new Int16Array(done.data.buffer, done.data.byteOffset, done.data.byteLength / 2),
            sampleRate: done.sampleRate,
            bitsPerSample: 16,
            channelCount: done.channelCount,
            numberOfFrames: done.numberOfFrames,
          });
        } else {
          onFrame(done);
        }
      }
    }
  };
}

/**
 * Lệnh ảnh mở màn cho tiến trình quay từ `lead_in` máy chủ gửi kèm lệnh mở phiên (`{ max_width, quality }`). Thiếu / sai thì `null`
 * (máy chủ cũ, mạng chưa biết là tốt). Tiến trình quay tự kẹp lần nữa và không vượt màn hình thật.
 */
export function castLeadInConfig(leadIn) {
  const width = Number(leadIn?.max_width);
  const quality = Number(leadIn?.quality ?? 80);
  if (!Number.isInteger(width) || width < 640 || width > 2560 || !Number.isInteger(quality) || quality < 10 || quality > 95) return null;
  return { lead_in_width: width, lead_in_quality: quality };
}

/**
 * Lệnh ảnh nét lúc đứng yên cho tiến trình quay từ thông số máy chủ gửi (`still_image_width` / `_quality` / `_after_ms`, 01/12/2026).
 * Thiếu `still_image_width` (máy chủ / người xem cũ) → `null`, không đổi gì; 0 = tắt. Tiến trình quay tự kẹp lần nữa.
 */
export function castStillImageConfig(src) {
  if (src?.still_image_width === undefined || src?.still_image_width === null) return null;
  const width = Number(src.still_image_width);
  const quality = Number(src.still_image_quality ?? 85);
  const afterMs = Number(src.still_image_after_ms ?? 700);
  if (!Number.isInteger(width) || (width !== 0 && (width < 640 || width > 3840))) return null;
  if (!Number.isInteger(quality) || quality < 10 || quality > 95 || !Number.isInteger(afterMs) || afterMs < 100 || afterMs > 30000) return null;
  return { still_image_width: width, still_image_quality: quality, still_image_after_ms: afterMs };
}

/**
 * Cờ ảnh nét của một khung (01/12/2026): `still` + `sid` (số ảnh nét); mảnh vá thêm `patch`, `px`/`py` (góc trong ảnh nét), `sw`/`sh`
 * (cỡ ảnh nét); `end` = màn hình đã đổi thật, bỏ ảnh nét (không ảnh). Dùng chung cho bộ đọc tiến trình quay và gói gửi qua kênh WebRTC để
 * không rơi trường nào ở giữa.
 */
export function stillFrameFields(msg) {
  if (!msg?.still) return {};
  const out = { still: true };
  if (Number.isInteger(msg.sid)) out.sid = msg.sid;
  if (msg.patch) Object.assign(out, { patch: true, px: msg.px, py: msg.py, sw: msg.sw, sh: msg.sh });
  if (msg.end) out.end = true;
  return out;
}

export function isDesktopCastSupported(platform = process.platform) {
  return platform === 'win32';
}

/**
 * Quản lý phiên phát hình ảnh và điều khiển máy tính từ xa.
 */
export function createDesktopCastManager({ dir = CAST_DIR, spawnImpl = spawn } = {}) {
  let activeSession = null;
  let prewarming = null;

  /** Biên dịch sẵn DLL C# ở nền khi daemon khởi động để lần mở phiên đầu tiên không mất ~800 ms chờ csc. */
  function prewarm() {
    if (!isDesktopCastSupported() || prewarming || activeSession) return prewarming;
    let files;
    try { files = hostFiles(dir); } catch { return null; }
    if (fs.existsSync(files.dll)) return null;
    prewarming = new Promise((resolve) => {
      try {
        const proc = spawnImpl('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', files.ps1,
        ], {
          env: {
            ...process.env,
            AIVIN_CAST_SRC: files.src,
            AIVIN_CAST_DLL: files.dll,
            AIVIN_CAST_COMPILE_ONLY: '1',
          },
          stdio: 'ignore',
          windowsHide: true,
        });
        proc.on('exit', () => { prewarming = null; resolve(true); });
        proc.on('error', () => { prewarming = null; resolve(false); });
        proc.unref?.();
      } catch {
        prewarming = null;
        resolve(false);
      }
    });
    return prewarming;
  }

  function start({
    sessionId,
    maxFps = 15,
    maxWidth = 1366,
    quality = 65,
    monitor = -1,
    onFrame,
    onMeta,
    onCursor,
    onCursorShape,
    onInputFocus,
    onPasteFailed,
    onDropRefused,
    onClipboard,
    onSecureDesktop,
    onCapture,
    rawPipe = false,
    inputTag = null,
    onReady,
    onError,
    onStop,
  } = {}) {
    if (activeSession) {
      stop();
    }

    if (!isDesktopCastSupported()) {
      onError?.(new Error('Desktop cast is currently supported on Windows only'));
      return null;
    }

    const files = hostFiles(dir);
    // Có nơi nhận khung thô (nguồn video WebRTC ở tiến trình con webrtcWorker.mjs) → tiến trình quay mở named pipe gửi I420; không thì chỉ JPEG.
    const pipeName = rawPipe ? `aivin-cast-${process.pid}-${randomBytes(6).toString('hex')}` : '';
    const argsJson = JSON.stringify({
      max_fps: maxFps,
      max_width: maxWidth,
      quality,
      monitor,
      ...(pipeName ? { pipe: pipeName } : {}),
      // Dấu bí mật của phiên trên thao tác bơm vào (humanInput.mjs) — chuỗi để không mất chính xác qua JSON.
      ...(Number.isSafeInteger(inputTag) && inputTag > 0 ? { input_tag: String(inputTag) } : {}),
    });

    const child = spawnImpl('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      files.ps1,
    ], {
      env: {
        ...process.env,
        AIVIN_CAST_SRC: files.src,
        AIVIN_CAST_DLL: files.dll,
        AIVIN_CAST_ARGS: argsJson,
      },
      windowsHide: true,
    });

    // Ghi vào stdin lúc tiến trình đang thoát (ống đã đóng) báo lỗi bất đồng bộ — không để thành lỗi không ai bắt.
    child.stdin?.on?.('error', () => {});
    let rl = readline.createInterface({ input: child.stdout });
    let packetSeq = 0;
    let cursorHidden = false;

    rl.on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }

      if (msg.t === 'ready') {
        onReady?.(msg);
      } else if (msg.t === 'frame') {
        onFrame?.({
          sessionId: session.sessionId,
          seq: ++packetSeq,
          image: msg.image,
          width: msg.width,
          height: msg.height,
          screenWidth: msg.screenWidth,
          screenHeight: msg.screenHeight,
          screenX: msg.screenX,
          screenY: msg.screenY,
          monitor: msg.monitor,
          screens: msg.screens,
          ts: msg.ts,
          stats: msg.stats,
          ...(msg.secureDesktop ? { secureDesktop: true } : {}),
          ...(msg.lead_in ? { lead_in: true } : {}),
          ...stillFrameFields(msg),
          ...(msg.chg ? { chg: true } : {}),
          ...(msg.iseq ? { iseq: msg.iseq, iseq_ms: msg.iseq_ms } : {}),
        });
      } else if (msg.t === 'meta') {
        onMeta?.({
          sessionId: session.sessionId,
          seq: ++packetSeq,
          width: msg.width,
          height: msg.height,
          screenWidth: msg.screenWidth,
          screenHeight: msg.screenHeight,
          screenX: msg.screenX,
          screenY: msg.screenY,
          monitor: msg.monitor,
          screens: msg.screens,
          ts: msg.ts,
          stats: msg.stats,
          ...(msg.secureDesktop ? { secureDesktop: true } : {}),
          ...(msg.chg ? { chg: true } : {}),
          ...(msg.iseq ? { iseq: msg.iseq, iseq_ms: msg.iseq_ms } : {}),
        });
      } else if (msg.t === 'cursor') {
        onCursor?.({ x: msg.x, y: msg.y, visible: msg.visible, shape: msg.shape });
      } else if (msg.t === 'cursor_shape') {
        onCursorShape?.({ id: msg.id, png: msg.png, hotX: msg.hotX, hotY: msg.hotY });
      } else if (msg.t === 'drop_refused') {
        onDropRefused?.();
      } else if (msg.t === 'paste_failed') {
        onPasteFailed?.();
      } else if (msg.t === 'input_focus') {
        onInputFocus?.({ editable: msg.editable === true });
      } else if (msg.t === 'cursor_hidden') {
        cursorHidden = msg.hidden === true;
      } else if (msg.t === 'clipboard') {
        // Ảnh / chụp màn hình: không kèm chữ, vẫn báo để người xem biết máy vừa copy.
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (text || msg.changed === true) onClipboard?.(text ? { text } : {});
      } else if (msg.t === 'secure_desktop') {
        onSecureDesktop?.({ active: msg.active === true });
      } else if (msg.t === 'capture') {
        onCapture?.({ mode: msg.mode, reason: msg.reason });
      } else if (msg.t === 'error') {
        onError?.(new Error(msg.error || 'Desktop cast error'));
      }
    });

    child.on('error', (err) => {
      onError?.(err);
      if (activeSession === session) activeSession = null;
    });

    child.on('close', () => {
      if (cursorHidden) {
        cursorHidden = false;
        restoreSystemCursors(spawnImpl);
      }
      if (activeSession === session) activeSession = null;
      onStop?.();
    });

    function sendInput(inputCmd) {
      if (!child.stdin || child.stdin.destroyed) return;
      try {
        const payload = JSON.stringify({ ...inputCmd, op: 'input' });
        child.stdin.write(payload + '\n');
      } catch {
        // bỏ qua lỗi ghi stdin nếu tiến trình đang đóng
      }
    }

    function config(configCmd) {
      if (!child.stdin || child.stdin.destroyed) return;
      try {
        const payload = JSON.stringify({ ...configCmd, op: 'config' });
        child.stdin.write(payload + '\n');
      } catch {
        // bỏ qua
      }
    }

    /** Bật / tắt nén JPEG (chỉ cần khi còn người xem chưa có video WebRTC). */
    let jpegOn = true;
    function setJpeg(on) {
      if (!pipeName || jpegOn === on) return;
      jpegOn = on;
      config({ jpeg: on });
    }

    /** Con trỏ không lồng vào khung hình mặc định (tránh hiện 2 con trỏ lệch nhau trên giao diện). */
    let cursorInFrame = false;
    function setCursorInFrame(on) {
      if (cursorInFrame === on) return;
      cursorInFrame = on;
      config({ cursor: on });
    }

    /** Bật / tắt thu âm thanh hệ thống qua WASAPI loopback. */
    let audioOn = false;
    function setAudio(on) {
      const next = on !== false;
      if (!pipeName || audioOn === next) return;
      audioOn = next;
      config({ audio: next });
    }

    /** Gửi ngay một khung (người xem mới nối, màn hình đang đứng yên). */
    function refresh() {
      if (!child.stdin || child.stdin.destroyed) return;
      try { child.stdin.write(JSON.stringify({ op: 'refresh' }) + '\n'); } catch { /* đang đóng */ }
    }

    /**
     * Dừng: gửi "stop" (tiến trình bỏ thao tác còn xếp hàng, nhả phím / nút đang giữ rồi tự thoát). Chỉ giết khi quá `STOP_GRACE_MS` — giết
     * sớm (trước đây 500 ms) giữa lúc kéo thả / tổ hợp phím là nút chuột, Ctrl / Shift kẹt xuống trên máy (TerminateProcess bỏ qua `finally`).
     */
    let killTimer = null;
    child.on('close', () => clearTimeout(killTimer));
    function stop() {
      if (activeSession === session) activeSession = null;
      if (killTimer) return;
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write('stop\n');
          child.stdin.end();
        }
      } catch {
        // bỏ qua
      }
      killTimer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // bỏ qua
        }
      }, STOP_GRACE_MS);
      killTimer.unref?.();
    }

    const session = {
      sessionId,
      child,
      sendInput,
      config,
      setJpeg,
      setCursorInFrame,
      setAudio,
      refresh,
      stop,
      pipeName,
    };
    activeSession = session;

    return activeSession;
  }

  function setSessionId(sessionId) {
    if (activeSession && sessionId) {
      activeSession.sessionId = sessionId;
    }
  }

  function sendInput(inputCmd) {
    if (activeSession) {
      activeSession.sendInput(inputCmd);
    }
  }

  function config(configCmd) {
    if (activeSession) {
      activeSession.config(configCmd);
    }
  }

  function stop() {
    if (activeSession) {
      activeSession.stop();
      activeSession = null;
    }
  }

  function setJpeg(on) {
    activeSession?.setJpeg(on);
  }

  function setCursorInFrame(on) {
    activeSession?.setCursorInFrame(on);
  }

  function setAudio(on) {
    activeSession?.setAudio(on);
  }

  function refresh() {
    activeSession?.refresh();
  }

  /** Tên named pipe khung thô của phiên đang phát (rỗng khi không bật `rawPipe`). */
  function pipeName() {
    return activeSession?.pipeName || '';
  }

  function isActive() {
    return activeSession !== null;
  }

  /** Mã phiên đang phát (BE đặt) — lệnh / thao tác mang mã khác bị bỏ. */
  function sessionId() {
    return activeSession?.sessionId || null;
  }

  return {
    prewarm,
    start,
    setSessionId,
    sessionId,
    sendInput,
    config,
    setJpeg,
    setCursorInFrame,
    setAudio,
    refresh,
    pipeName,
    stop,
    isActive,
  };
}
