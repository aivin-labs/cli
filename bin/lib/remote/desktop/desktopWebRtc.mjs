import os from 'os';
import { stillFrameFields } from './desktopCast.mjs';
/**
 * Desktop Cast WebRTC transport. Có `nonstandard.RTCVideoSource` (02/11/2026): hình đi video track — libwebrtc mã hoá VP8 liên khung, tự
 * chỉnh bitrate theo mạng; âm thanh hệ thống đi `nonstandard.RTCAudioSource` (Opus 48 kHz); kênh `aivin-desktop-frames` chỉ mang gói meta
 * (kích thước, màn hình) để FE quy đổi toạ độ. Không có: JPEG theo khung qua kênh dữ liệu không thứ tự (khung cũ không bao giờ xếp trước
 * khung mới). Quay màn hình + thu âm ở desktopCast.mjs; JPEG qua Socket.IO là đường lùi khi không có runtime native.
 */

const MAX_BUFFERED_BYTES = 512 * 1024;
/** Kênh thao tác chuột / phím người xem → máy: tin cậy + đúng thứ tự (nhả chuột không được đến trước nhấn), đi thẳng peer-to-peer. */
export const INPUT_CHANNEL = 'aivin-desktop-input';
const MAX_INPUT_MESSAGE_BYTES = 25 * 1024 * 1024;
/** Kênh tệp người xem kéo thả / dán vào màn hình (castFileDrop.mjs): tin cậy + đúng thứ tự, tách khỏi kênh thao tác để tệp lớn không làm trễ chuột. */
export const FILE_CHANNEL = 'aivin-desktop-files';
const MAX_FILE_CHUNK_BYTES = 256 * 1024;
/** Kênh riêng cho vị trí chuột: không gửi lại, không giữ thứ tự — mất một gói thì gói sau đè lên, không bắt các thao tác sau xếp hàng chờ như kênh tin cậy. */
export const POINTER_CHANNEL = 'aivin-desktop-pointer';
const MAX_POINTER_MESSAGE_BYTES = 512;
/**
 * Kênh ảnh nét lúc đứng yên (01/12/2026): tin cậy, giữ thứ tự. Ảnh vài trăm KB qua kênh khung (không gửi lại) mất một mảnh là mất cả
 * ảnh, mà máy chỉ gửi một lần mỗi đợt yên; mảnh vá (vùng nhỏ đổi trên ảnh nét) phải tới đủ và đúng thứ tự, không thì ảnh nét lệch màn
 * hình thật. Kênh riêng nên không chặn thao tác / khung khác. FE (kể cả bản cũ) đưa kênh lạ vào bộ xử lý khung chung; người xem cũ không
 * xin ảnh nét nên kênh này không có gì.
 */
export const STILL_CHANNEL = 'aivin-desktop-still';
const MAX_STILL_BUFFERED_BYTES = 2 * 1024 * 1024;

const MAX_CURSOR_SHAPES = 64;
/** Thử nối lại khi peer hỏng hẳn (`failed`): dựng peer mới, cùng người xem; hết lượt thì ở lại JPEG. Peer nối được thì đặt lại. */
const RECONNECT_DELAYS_MS = [1000, 3000, 8000];
/**
 * Báo người xem ước lượng băng thông của bộ gửi (`availableOutgoingBitrate`, kbps) theo nhịp này. FE dựa vào đó để lúc mở phiên nhảy thẳng
 * lên bậc nét mạng chịu được thay vì chờ QP: vài giây đầu QP còn ~105 cả trên mạng tốt, còn ước lượng lên trần sau ~2 s (đo trong máy
 * 11/11/2026); đường yếu thì ước lượng ở thấp, FE không nhảy.
 */
const BWE_REPORT_MS = 1000;

/** Ước lượng băng thông bộ gửi của cặp đường đang dùng (kbps), không có thì `null`. */
export function outgoingBitrateKbps(report) {
  const stats = [];
  report?.forEach?.((s) => stats.push(s));
  const selected = stats.find(s => s.type === 'transport' && s.selectedCandidatePairId)?.selectedCandidatePairId;
  const pair = stats.find(s => s.type === 'candidate-pair' && s.id === selected && Number.isFinite(s.availableOutgoingBitrate))
    || stats.find(s => s.type === 'candidate-pair' && s.nominated && Number.isFinite(s.availableOutgoingBitrate));
  return pair && pair.availableOutgoingBitrate > 0 ? Math.round(pair.availableOutgoingBitrate / 1000) : null;
}

/**
 * Xếp codec hình trong offer theo `codecs` máy chủ gửi (vd `['AV1', 'VP8']`): người xem chọn codec đầu tiên trong danh sách mà nó giải mã được,
 * không được thì rơi về codec sau (Safari đời cũ không có AV1 → VP8). Đo 12/11/2026 (Chromium, đường giới hạn): AV1 cần khoảng nửa băng
 * thông VP8 ở cùng số khung/giây, đường 1 Mbps nét ở giây 3 thay vì 14; VP9 ở chế độ màn hình bị libwebrtc giới hạn 5 khung/giây nên không dùng.
 * Codec không có trong offer thì bỏ qua; danh sách rỗng thì giữ nguyên.
 */
export function preferVideoCodecs(sdp, codecs) {
  if (!sdp || !Array.isArray(codecs) || !codecs.length) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const wanted = [];
  for (const name of codecs) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9]+$/.test(name)) continue;
    for (const line of lines) {
      const m = /^a=rtpmap:(\d+) ([^/]+)\//.exec(line);
      if (m && m[2].toUpperCase() === name.toUpperCase() && !wanted.includes(m[1])) wanted.push(m[1]);
    }
  }
  if (!wanted.length) return sdp;
  return lines.map((line) => {
    if (!line.startsWith('m=video ')) return line;
    const parts = line.split(' ');
    const rest = parts.slice(3);
    return [...parts.slice(0, 3), ...wanted.filter((pt) => rest.includes(pt)), ...rest.filter((pt) => !wanted.includes(pt))].join(' ');
  }).join(eol);
}

/**
 * Ghi băng thông video vào SDP answer (bên gửi đọc từ đây): mặc định libwebrtc trần ~2,5 Mbps, cuộn trang chữ 1440x810 chỉ còn ~7,5 khung/giây
 * (đo 03/11/2026). `{ start_kbps, min_kbps, max_kbps }` do BE gửi (`config/device_agent.json`); thiếu thì giữ nguyên SDP.
 * Ba số này ghi cho VP8. `cap_all_codecs` (chế độ tiết kiệm mạng): AV1 chỉ ghi thêm TRẦN. Đo 01/12/2026, 960x540, hình đổi liên tục, cấu
 * hình trần 900: AV1 không ghi gì gửi ~2000 kbps, ghi trần còn ~1170; ghi cả start / min cho AV1 không hơn, `b=AS` làm lúc lâu mới nét.
 * Chế độ thường để AV1 tự chỉnh (đo cùng ngày: ghi trần không cho kết quả tốt hơn ổn định).
 */
export function withVideoBitrate(sdp, bitrate) {
  const params = [['x-google-start-bitrate', bitrate?.start_kbps], ['x-google-min-bitrate', bitrate?.min_kbps], ['x-google-max-bitrate', bitrate?.max_kbps]]
    .filter(([, v]) => Number.isFinite(v) && v > 0)
    .map(([k, v]) => `${k}=${Math.round(v)}`)
    .join(';');
  if (!params || typeof sdp !== 'string') return sdp;
  const cap = bitrate.cap_all_codecs === true && bitrate.max_kbps > 0 ? `x-google-max-bitrate=${Math.round(bitrate.max_kbps)}` : '';
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(eol);
  const out = [];
  for (const line of lines) {
    const codec = line.match(/^a=rtpmap:(\d+) (VP8|AV1)\/90000/i);
    out.push(line);
    const added = !codec ? '' : codec[2].toUpperCase() === 'VP8' ? params : cap;
    if (!added) continue;
    const fmtp = lines.findIndex(l => l.startsWith(`a=fmtp:${codec[1]} `));
    if (fmtp < 0) out.push(`a=fmtp:${codec[1]} ${added}`);
    else lines[fmtp] = `${lines[fmtp]};${added}`;
  }
  return out.join(eol);
}

export function packDesktopFrame(frame) {
  const image = Buffer.from(String(frame?.image || ''), 'base64');
  const meta = Buffer.from(JSON.stringify({
    t: 'frame', sessionId: frame?.sessionId, seq: frame?.seq, ts: frame?.ts,
    width: frame?.width, height: frame?.height,
    screenWidth: frame?.screenWidth, screenHeight: frame?.screenHeight,
    screenX: frame?.screenX, screenY: frame?.screenY,
    monitor: frame?.monitor, screens: frame?.screens, stats: frame?.stats,
    ...(frame?.secureDesktop ? { secureDesktop: true } : {}),
    // Trước 01/12/2026 các cờ này bị rơi ở đây: đo bấm -> thấy hình (iseq) và ảnh mở màn chỉ chạy được qua máy chủ.
    ...(frame?.iseq ? { iseq: frame.iseq, iseq_ms: frame.iseq_ms } : {}),
    ...(frame?.lead_in ? { lead_in: true } : {}),
    ...stillFrameFields(frame),
    ...(frame?.chg ? { chg: true } : {}),
    mime: 'image/jpeg', bytes: image.length,
  }) + '\n');
  return Buffer.concat([meta, image]);
}

export function unpackDesktopFrame(packet) {
  const buf = Buffer.isBuffer(packet) ? packet : Buffer.from(packet);
  const nl = buf.indexOf(0x0a);
  if (nl <= 0) return null;
  try {
    const meta = JSON.parse(buf.subarray(0, nl).toString('utf8'));
    const imageBytes = buf.subarray(nl + 1);
    return { meta, imageBytes, jpeg: imageBytes };
  } catch {
    return null;
  }
}

/** Địa chỉ đầu bên kia của cặp đường truyền đang dùng (từ `pc.getStats()`), hoặc null. */
export function selectedRemoteAddress(report) {
  if (!report) return null;
  const all = typeof report.values === 'function' ? [...report.values()] : Object.values(report);
  const byId = new Map(all.filter((r) => r?.id).map((r) => [r.id, r]));
  const transport = all.find((r) => r?.type === 'transport' && r.selectedCandidatePairId);
  const pair = (transport && byId.get(transport.selectedCandidatePairId))
    || all.find((r) => r?.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded')));
  const remote = pair && byId.get(pair.remoteCandidateId);
  const address = remote?.address || remote?.ip || null;
  return address ? { address: String(address), type: remote.candidateType || null } : null;
}

const stripZone = (ip) => String(ip || '').trim().toLowerCase().replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');

/**
 * Đầu bên kia là CHÍNH máy này: loopback, hoặc trùng một địa chỉ của card mạng trên máy. Hai PC cùng mạng LAN có địa chỉ nội bộ khác nhau;
 * cùng IP công cộng (srflx sau NAT) không tính — địa chỉ đó không thuộc card mạng nào của máy.
 */
export function isOwnAddress(address, interfaces = os.networkInterfaces()) {
  const a = stripZone(address);
  if (!a || a.endsWith('.local')) return false;
  if (a === '::1' || /^127\./.test(a)) return true;
  return Object.values(interfaces || {}).flat().some((i) => i?.address && stripZone(i.address) === a);
}

export function createDesktopWebRtc({ emitSignal = () => {}, emitStatus = () => {}, onInput = () => {}, onFile = () => {}, onFileChunk = () => {}, onPeerReady = () => {}, onCursorMode = () => {}, loadRuntime, localViewerCheck = process.env.AIVIN_CAST_LOCAL_CHECK !== '0' } = {}) {
  const peers = new Map();
  /** Hình con trỏ đã thấy trong phiên — người xem nối sau vẫn nhận đủ (bộ quay chỉ gửi mỗi hình một lần). */
  const cursorShapes = new Map();
  let runtime = null;
  let sequence = 0;
  /**
   * Một nguồn video + một nguồn âm thanh dùng chung mọi người xem (một lần quay → nhiều track). Bẫy wrtc 0.10.0 (đo 02/11/2026): đã tạo
   * RTCVideoSource / RTCAudioSource thì tiến trình THOÁT TỰ NHIÊN (hết event loop) bị segfault lúc huỷ native — `process.exit()` thì sạch.
   * Daemon luôn thoát bằng `process.exit` (stopForGood / tín hiệu / tự cập nhật); thêm đường thoát mới phải giữ như vậy, không thì trình giữ chạy tưởng CLI sập.
   */
  let videoSource = null;
  let audioSource = null;
  // Không nhớ kết quả rỗng: runtime có thể vừa tải xong ở nền (webrtcRuntime.mjs) — phiên xem sau dùng được ngay, không cần khởi động lại.
  const load = async () => {
    if (runtime) return runtime;
    runtime = await (loadRuntime ? loadRuntime() : import('@roamhq/wrtc').catch(() => null));
    return runtime;
  };

  /** Peer hỏng hẳn: dựng lại sau một nhịp (BE chuyển offer mới, FE tự nối lại). Trong lúc chờ người xem nhận JPEG. */
  function scheduleReconnect(peer) {
    if (peer.retryTimer || peer.attempt >= RECONNECT_DELAYS_MS.length) return;
    peer.retryTimer = setTimeout(() => {
      if (peers.get(peer.viewerId) !== peer) return;
      start({ sessionId: peer.sessionId, viewerId: peer.viewerId, iceServers: peer.iceServers, videoBitrate: peer.videoBitrate, videoCodecs: peer.videoCodecs, audio: peer.audioEnabled, attempt: peer.attempt + 1 }).catch(() => false);
    }, RECONNECT_DELAYS_MS[peer.attempt]);
    peer.retryTimer.unref?.();
  }

  async function start({ sessionId, viewerId, iceServers = [], videoBitrate = null, videoCodecs = null, audio = true, attempt = 0 }) {
    close(viewerId);
    const wrtc = await load();
    const RTCPeerConnection = wrtc?.RTCPeerConnection || wrtc?.default?.RTCPeerConnection;
    if (!RTCPeerConnection) return false;
    const pc = new RTCPeerConnection({ iceServers });
    const channel = pc.createDataChannel('aivin-desktop-frames', { ordered: false, maxRetransmits: 0 });
    const inputChannel = pc.createDataChannel(INPUT_CHANNEL, { ordered: true });
    const fileChannel = pc.createDataChannel(FILE_CHANNEL, { ordered: true });
    const pointerChannel = pc.createDataChannel(POINTER_CHANNEL, { ordered: false, maxRetransmits: 0 });
    const stillChannel = pc.createDataChannel(STILL_CHANNEL, { ordered: true });
    const VideoSource = wrtc?.nonstandard?.RTCVideoSource || wrtc?.default?.nonstandard?.RTCVideoSource;
    const AudioSource = wrtc?.nonstandard?.RTCAudioSource || wrtc?.default?.nonstandard?.RTCAudioSource;
    const MediaStream = wrtc?.MediaStream || wrtc?.default?.MediaStream;
    if (VideoSource && !videoSource) videoSource = new VideoSource({ isScreencast: true });
    if (AudioSource && !audioSource) audioSource = new AudioSource();
    const track = videoSource ? videoSource.createTrack() : null;
    const audioTrack = audioSource && audio !== false ? audioSource.createTrack() : null;
    // Hình và tiếng mỗi thứ một MediaStream: chung một luồng thì trình duyệt giữ hình lại để khớp với tiếng. Đo 01/12/2026 (Chrome thật,
    // cùng máy, 3 lượt): khung hiện ra p50 43–50 ms, p95 68–84 ms khi chung; tách ra 34 ms / 52 ms, bằng lúc không có tiếng.
    for (const media of [track, audioTrack]) if (media) MediaStream ? pc.addTrack(media, new MediaStream([media])) : pc.addTrack(media);
    const peer = {
      pc, channel, inputChannel, fileChannel, pointerChannel, stillChannel, skipStillSid: null, pointerSeq: 0,
      track, video: !!track,
      audioTrack, audio: !!audioTrack, audioEnabled: audio !== false,
      sessionId, viewerId, iceServers, videoBitrate, videoCodecs, attempt, retryTimer: null, bweTimer: null, open: false, dropped: 0,
    };
    fileChannel.binaryType = 'arraybuffer';
    fileChannel.onmessage = ({ data }) => {
      if (typeof data !== 'string') {
        const bytes = Buffer.from(data);
        if (bytes.length <= MAX_FILE_CHUNK_BYTES) onFileChunk(viewerId, bytes);
        return;
      }
      if (data.length > MAX_INPUT_MESSAGE_BYTES) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      // Mã phiên lấy từ peer như kênh thao tác.
      onFile(viewerId, msg, peer.sessionId);
    };
    inputChannel.onmessage = ({ data }) => {
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      if (text.length > MAX_INPUT_MESSAGE_BYTES) return;
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg?.control === 'cursor') {
        peer.localCursor = msg.local === true;
        if (peer.localCursor) for (const shape of cursorShapes.values()) sendShape(peer, shape);
        onCursorMode();
        return;
      }
      if (msg?.control === 'audio') {
        peer.audioEnabled = msg.enabled !== false && msg.muted !== true;
        if (peer.audioTrack) peer.audioTrack.enabled = peer.audioEnabled;
        onCursorMode();
        return;
      }
      if (msg?.control === 'clipboard') {
        if (typeof msg.text === 'string' && msg.text) {
          onInput({ action: msg.paste === true ? 'paste' : 'clipboard', text: msg.text, session_id: peer.sessionId }, viewerId);
        }
        return;
      }
      // Mã phiên lấy từ peer (đã gắn lúc BE mời), không tin mã trong gói.
      onInput({ ...msg, session_id: peer.sessionId }, viewerId);
    };
    pointerChannel.onmessage = ({ data }) => {
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      if (text.length > MAX_POINTER_MESSAGE_BYTES) return;
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      // Chỉ nhận di chuột: nhấn, nhả, phím phải đi kênh tin cậy. Gói đến muộn hơn gói mới nhất thì bỏ.
      if (msg?.action !== 'move' || !(msg.n > peer.pointerSeq)) return;
      peer.pointerSeq = msg.n;
      const { n: _n, ...cmd } = msg;
      onInput({ ...cmd, session_id: peer.sessionId }, viewerId);
    };
    peers.set(viewerId, peer);
    channel.binaryType = 'arraybuffer';
    const reportBwe = async () => {
      if (!peer.open || inputChannel.readyState !== 'open') return;
      const kbps = outgoingBitrateKbps(await pc.getStats().catch(() => null));
      if (kbps === null || peers.get(viewerId) !== peer || inputChannel.readyState !== 'open') return;
      try { inputChannel.send(JSON.stringify({ t: 'bwe', kbps })); } catch { /* kênh vừa đóng */ }
    };
    const markConnected = () => {
      peer.open = true;
      peer.attempt = 0;
      if (peer.video && !peer.bweTimer) {
        peer.bweTimer = setInterval(() => { void reportBwe(); }, BWE_REPORT_MS);
        peer.bweTimer.unref?.();
      }
      emitStatus({ session_id: sessionId, viewer_id: viewerId, state: 'connected', transport: 'webrtc', video: peer.video, audio: peer.audio });
      onPeerReady(viewerId);
      void checkLocalViewer();
    };
    // Người xem đang ngồi ngay trên máy này (trình duyệt cùng máy → đường truyền đi qua loopback / card mạng của chính máy): xem tiếp là hình lặp
    // vô tận. Báo máy chủ `local_viewer` (dừng người xem này, nhớ lại cho lần sau) và đóng kết nối — bắt được cả khi trang không gắn được mã vào
    // tiêu đề (trình duyệt nhúng trong app khác). Cặp đường truyền đôi khi chưa chốt lúc kênh vừa mở → hỏi lại một lần.
    const checkLocalViewer = async (retry = true) => {
      if (!localViewerCheck || peer.localChecked || peers.get(viewerId) !== peer || typeof pc.getStats !== 'function') return;
      const remote = selectedRemoteAddress(await Promise.resolve().then(() => pc.getStats()).catch(() => null));
      if (!remote) {
        if (retry) { const t = setTimeout(() => { void checkLocalViewer(false); }, 1000); t.unref?.(); }
        return;
      }
      peer.localChecked = true;
      if (!isOwnAddress(remote.address)) return;
      emitStatus({ session_id: sessionId, viewer_id: viewerId, state: 'local_viewer', transport: 'none', candidate_type: remote.type });
      close(viewerId);
    };
    channel.onopen = markConnected;
    // Kênh đóng trước khi peer báo `failed` (chạy thật: ~19 s): báo ngay để BE gửi JPEG, không để người xem đứng hình trong lúc đó.
    channel.onclose = () => {
      const wasOpen = peer.open;
      peer.open = false;
      if (wasOpen && peers.get(viewerId) === peer) emitStatus({ session_id: sessionId, viewer_id: viewerId, state: 'disconnected', transport: 'jpeg' });
    };
    pc.onicecandidate = ({ candidate }) => {
      emitSignal({ session_id: sessionId, viewer_id: viewerId, type: 'ice', candidate: candidate?.toJSON?.() || candidate || null });
    };
    pc.onconnectionstatechange = () => {
      if (peers.get(viewerId) !== peer) return;
      const state = pc.connectionState;
      if (['failed', 'closed', 'disconnected'].includes(state)) {
        const wasOpen = peer.open;
        peer.open = false;
        if (wasOpen || state !== 'disconnected') emitStatus({ session_id: sessionId, viewer_id: viewerId, state, transport: 'jpeg' });
        if (state === 'failed') scheduleReconnect(peer);
      } else if (state === 'connected' && !peer.open && channel.readyState === 'open') {
        // Mạng chập chờn: `disconnected` tự hồi về `connected` nhưng kênh không mở lại (onopen không chạy lần nữa) — không có nhánh này là kẹt JPEG.
        markConnected();
      }
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription({ type: 'offer', sdp: preferVideoCodecs(offer.sdp, videoCodecs) });
    emitSignal({ session_id: sessionId, viewer_id: viewerId, type: 'offer', sdp: pc.localDescription?.sdp, ice_servers: iceServers });
    return true;
  }

  async function signal(msg) {
    const peer = peers.get(String(msg?.viewer_id || ''));
    if (!peer || msg?.session_id !== peer.sessionId) return false;
    if (msg.type === 'answer' && msg.sdp) {
      await peer.pc.setRemoteDescription({ type: 'answer', sdp: withVideoBitrate(msg.sdp, peer.videoBitrate) });
      return true;
    }
    if (msg.type === 'ice') {
      await peer.pc.addIceCandidate(msg.candidate || null).catch(() => {});
      return true;
    }
    return false;
  }

  /**
   * JPEG cho người xem chưa có video; người có video chỉ nhận gói meta (không ảnh). Ảnh nét lúc đứng yên (`still`, kể cả mảnh vá) đi kênh
   * ảnh nét tới mọi người xem; người xem phủ nó lên hình tới khung `chg` kế tiếp.
   */
  function push(frame) {
    const packet = packDesktopFrame({ ...frame, seq: ++sequence });
    const metaPacket = packDesktopFrame({ ...frame, image: '', seq: sequence });
    let sent = 0;
    for (const peer of peers.values()) {
      if (!peer.open || peer.channel.readyState !== 'open') continue;
      if (frame.still) {
        if (sendStill(peer, frame, packet)) sent++;
        continue;
      }
      if (peer.video) {
        try { peer.channel.send(metaPacket); } catch { /* kênh vừa đóng */ }
        continue;
      }
      if (peer.channel.bufferedAmount > MAX_BUFFERED_BYTES) { peer.dropped++; continue; }
      try { peer.channel.send(packet); sent++; } catch { peer.dropped++; }
    }
    return sent;
  }

  /**
   * Ảnh nét chỉ đi kênh ảnh nét (kênh khung không gửi lại: mất mảnh vá là ảnh nét lệch). Kênh chưa mở thì bỏ, người xem ở lại video.
   * Ảnh nét đầy đủ bỏ được khi kênh còn dồn nhiều (lượt sau gửi lại); đã bỏ ảnh nào thì bỏ luôn mảnh vá / tin kết thúc của ảnh đó.
   * Mảnh vá và tin kết thúc luôn gửi.
   */
  function sendStill(peer, frame, packet) {
    if (peer.stillChannel?.readyState !== 'open') return false;
    if (frame.patch || frame.end) {
      if (peer.skipStillSid === frame.sid) return false;
    } else if (peer.stillChannel.bufferedAmount > MAX_STILL_BUFFERED_BYTES) {
      peer.skipStillSid = frame.sid;
      peer.dropped++;
      return false;
    } else {
      peer.skipStillSid = null;
    }
    try { peer.stillChannel.send(packet); return true; } catch { peer.dropped++; return false; }
  }

  function sendShape(peer, shape) {
    if (peer.inputChannel?.readyState !== 'open') return;
    try { peer.inputChannel.send(JSON.stringify({ t: 'cursor_shape', ...shape })); } catch { /* kênh vừa đóng */ }
  }

  /** Vị trí con trỏ: kênh không gửi lại — mất một gói thì gói sau đè lên. Chỉ tới người xem đã báo tự vẽ con trỏ. */
  function pushCursor(cursor) {
    const packet = Buffer.from(JSON.stringify({ t: 'cursor', ...cursor }) + '\n');
    for (const peer of peers.values()) {
      if (!peer.localCursor || !peer.open || peer.channel.readyState !== 'open') continue;
      try { peer.channel.send(packet); } catch { /* kênh vừa đóng */ }
    }
  }

  /** Hình con trỏ: kênh tin cậy (kênh thao tác) vì chỉ gửi một lần. */
  function pushCursorShape(shape) {
    if (cursorShapes.size >= MAX_CURSOR_SHAPES) cursorShapes.delete(cursorShapes.keys().next().value);
    cursorShapes.set(shape.id, shape);
    for (const peer of peers.values()) if (peer.localCursor) sendShape(peer, shape);
  }

  /** Ô đang có tiêu điểm trên máy có phải ô nhập chữ không (sau cú nhấp của người xem) — trình duyệt điện thoại tự mở / đóng bàn phím ảo. */
  function pushInputFocus(focus) {
    const packet = JSON.stringify({ t: 'input_focus', editable: focus?.editable === true });
    for (const peer of peers.values()) {
      if (peer.inputChannel?.readyState !== 'open') continue;
      try { peer.inputChannel.send(packet); } catch { /* kênh vừa đóng */ }
    }
  }

  /** Máy từ xa vừa copy (chữ thì kèm nội dung) → báo trình duyệt người xem qua kênh điều khiển: Ctrl + V sau đó dán của máy. */
  function pushClipboard(clip) {
    const text = typeof clip?.text === 'string' ? clip.text : '';
    const packet = JSON.stringify(text ? { t: 'clipboard', text } : { t: 'clipboard' });
    for (const peer of peers.values()) {
      if (peer.inputChannel?.readyState !== 'open') continue;
      try { peer.inputChannel.send(packet); } catch { /* kênh vừa đóng */ }
    }
  }

  /** Báo máy từ xa vừa vào / thoát vùng màn hình bảo mật Windows (hộp thoại quyền quản trị UAC hoặc màn hình khóa). */
  function pushSecureDesktop(sec) {
    const packet = JSON.stringify({ t: 'secure_desktop', active: sec?.active === true });
    for (const peer of peers.values()) {
      if (peer.inputChannel?.readyState !== 'open') continue;
      try { peer.inputChannel.send(packet); } catch { /* kênh vừa đóng */ }
    }
  }

  /** Trả lời đúng người xem đang gửi tệp. */
  function replyFile(viewerId, msg) {
    const channel = peers.get(String(viewerId || ''))?.fileChannel;
    if (channel?.readyState !== 'open') return;
    try { channel.send(JSON.stringify(msg)); } catch { /* kênh vừa đóng */ }
  }

  /** Mọi người xem đều có video và tự vẽ con trỏ → bộ quay thôi lồng con trỏ vào khung. */
  function localCursor() {
    return peers.size > 0 && [...peers.values()].every(p => p.video && p.open && p.localCursor);
  }

  /** Khung thô I420 từ tiến trình quay → nguồn video (mọi track cùng nguồn). */
  function pushRaw(frame) {
    if (!videoSource || ![...peers.values()].some(p => p.video && p.open)) return false;
    try { videoSource.onFrame(frame); return true; } catch { return false; }
  }

  /** Khung âm thanh PCM 16-bit 10 ms từ tiến trình quay → nguồn âm thanh (mọi track cùng nguồn). */
  function pushAudio(audio) {
    if (!audioSource || !needsAudio()) return false;
    const sampleRate = audio?.sampleRate || 48000;
    const channelCount = audio?.channelCount || 2;
    const framesPer10ms = Math.floor(sampleRate / 100);
    const samplesPer10ms = framesPer10ms * channelCount;
    const samples = audio?.samples;
    if (!samples || samples.length < samplesPer10ms) return false;
    try {
      for (let off = 0; off + samplesPer10ms <= samples.length; off += samplesPer10ms) {
        const chunk = off === 0 && samples.length === samplesPer10ms ? samples : samples.subarray(off, off + samplesPer10ms);
        audioSource.onData({
          samples: chunk,
          sampleRate,
          bitsPerSample: audio.bitsPerSample || 16,
          channelCount,
          numberOfFrames: framesPer10ms,
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Còn người xem cần âm thanh (đã nối WebRTC + có audio track + chưa tắt tiếng). */
  function needsAudio() { return [...peers.values()].some(p => p.audio && p.open && p.audioEnabled !== false); }
  function hasAudio() { return [...peers.values()].some(p => p.audio); }

  /** Bật / tắt âm thanh cho toàn bộ người xem trong phiên. */
  function setAudio(enabled) {
    const next = enabled !== false;
    for (const peer of peers.values()) {
      peer.audioEnabled = next;
      if (peer.audioTrack) peer.audioTrack.enabled = next;
    }
    onCursorMode();
  }

  /** Còn người xem cần ảnh JPEG (chưa nối WebRTC, hoặc nối nhưng không có video). */
  function needsJpeg() { return needsFallback() || [...peers.values()].some(p => !p.video); }
  function hasVideo() { return [...peers.values()].some(p => p.video); }

  function anyOpen() { return [...peers.values()].some(p => p.open && p.channel.readyState === 'open'); }
  function needsFallback() { return peers.size === 0 || [...peers.values()].some(p => !p.open || p.channel.readyState !== 'open'); }

  function close(viewerId) {
    const peer = peers.get(String(viewerId || ''));
    if (!peer) return;
    peers.delete(String(viewerId));
    clearTimeout(peer.retryTimer);
    clearInterval(peer.bweTimer);
    try { peer.channel.close(); } catch { /* already closed */ }
    try { peer.inputChannel?.close(); } catch { /* already closed */ }
    try { peer.fileChannel?.close(); } catch { /* already closed */ }
    try { peer.pointerChannel?.close(); } catch { /* already closed */ }
    try { peer.stillChannel?.close(); } catch { /* already closed */ }
    try { peer.track?.stop(); } catch { /* already stopped */ }
    try { peer.audioTrack?.stop(); } catch { /* already stopped */ }
    try { peer.pc.close(); } catch { /* already closed */ }
  }

  function closeAll() { for (const id of [...peers.keys()]) close(id); cursorShapes.clear(); }
  return {
    start, signal, push, pushRaw, pushAudio, pushCursor, pushCursorShape, pushInputFocus, pushClipboard, pushSecureDesktop, replyFile,
    localCursor, needsJpeg, hasVideo, needsAudio, hasAudio, setAudio, anyOpen, needsFallback, close, closeAll,
  };
}
