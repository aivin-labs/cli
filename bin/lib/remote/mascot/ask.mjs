import { randomUUID } from 'crypto';
import { ChatEventKind, DeviceEvent, NotifyKind, ServerFeature, VoiceEventKind } from '../constants.mjs';
import { createAdpcmEncoder, decodeAdpcm, VOICE_CODEC } from './adpcm.mjs';
import { diagramSourceOf, imageUrlsOf, normalizeBlocks, withImageFiles } from './blocks.mjs';
import { openWebview, renderDiagram } from './diagramRender.mjs';
import { fetchMascotImage } from './images.mjs';
import { fileChip } from './fileChips.mjs';
import { lucidePath } from './lucideIcons.mjs';
import { safeLinkUrl, safeWebUrl } from './safeUrl.mjs';
import { createLocalLinkRegistry, LOCAL_LINK_PREFIX, localOpenTarget, LocalOpenKind, openLocal as openLocalPath } from './localOpen.mjs';
import { MascotText, mascotText } from './strings.mjs';

/**
 * Ô hỏi của linh vật, phía daemon (29/10/2026): chủ máy gõ hoặc nói với bot → lượt chat THẬT trên Aivin qua socket của máy
 * (`device:chat`, BE chạy như gõ trên web, trong phiên riêng của máy) → tiến trình + câu trả lời về qua `device:chat_event` rồi hiện trong
 * ô hỏi. Mỗi lúc một câu.
 *
 * Nói chuyện (realtime): cửa sổ bấm mic → `device:voice_start` → BE mở đúng phiên thoại của nút mic trên web (model giọng nói, nói chen,
 * việc nặng giao agent) → `ready` báo tần số → cửa sổ mở mic + loa; mic đi lên từng đoạn ~100 ms (`device:voice_audio`), tiếng bot về
 * (`audio`) chuyển thẳng xuống cửa sổ (`voice_play`), chữ hai bên hiện thành dòng chat. Rớt mạng / BE đóng phiên → báo cửa sổ dừng.
 * BE chưa có nói chuyện (không báo `voice` khi chào): cùng bộ thu đó nhưng gom lại, bấm mic lần nữa → WAV → `device:stt` → hỏi như câu gõ
 * (CLI phát hành trước BE vẫn dùng được mic).
 *
 * Màn hình: câu hỏi / cuộc nói chuyện mang theo `context.window` = cửa sổ chủ máy đang dùng ngay trước khi với tới bot (`{ window: '0x..',
 * title, process }`) — agent biết "cái này" là gì để `gui.observe` / `screen.capture` đúng chỗ. Công cụ `gui.*` không nói cửa sổ mà focus
 * đang ở chính bot → dùng cửa sổ đó (`userWindow()`, client.mjs nối vào gui/index.mjs).
 * Phiên realtime tính phí theo thời gian mà mic gửi cả lúc im lặng (BE chỉ tự đóng sau 30 phút): không ai nói, bot không nói 60 s → tự kết
 * thúc (đang chờ agent làm việc thì 3 phút). Đang ghi biên bản họp (`micBusy()`) thì không mở — giọng bot / câu nói với bot sẽ lọt vào biên bản.
 *
 * Chữ chạy (30/10/2026): câu hỏi xin `stream: true` → BE (mới) gửi `delta` = câu trả lời đang viết (cả câu tới lúc đó) → một dòng bot cập nhật
 * tại chỗ (nhạt); câu chốt (bản rút gọn, "(chi tiết trên Aivin)") thay đúng dòng đó. BE cũ / lượt chạy ở node khác: chỉ có câu chốt như trước.
 *
 * Lệnh gửi cửa sổ: `chat { role: user | assistant | progress | error, id, text, remove? }`, `chat_busy { busy }`, `ask_status { text }`,
 * `ask_choices { options: [{ id, text, icon? }], multiple }` (rỗng = bỏ nút; multiple = tích nhiều mục rồi xác nhận), `chat_clear` (chat mới),
 * `voice_begin { in_rate, out_rate, state? }`, `voice_play { audio }`, `voice_flush`, `voice_state { state }`, `voice_end { text? }`.
 */

export const ChatRole = Object.freeze({ USER: 'user', ASSISTANT: 'assistant', PROGRESS: 'progress', ERROR: 'error' });
export const AskCommand = Object.freeze({ CHAT: 'chat', BUSY: 'chat_busy', STATUS: 'ask_status', CHOICES: 'ask_choices', PIN: 'ask_pin', CLEAR: 'chat_clear', FILES: 'ask_files' });
/** Tiền tố id dòng câu hỏi đang chờ (index.mjs gửi lại dòng này khi cửa sổ dựng lại). */
export const QUESTION_ROW = 'q-';
export const VoiceCommand = Object.freeze({ BEGIN: 'voice_begin', PLAY: 'voice_play', FLUSH: 'voice_flush', STATE: 'voice_state', END: 'voice_end' });
export const VoiceState = Object.freeze({ LISTENING: 'listening', THINKING: 'thinking', SPEAKING: 'speaking', RECORDING: 'recording' });

const PROGRESS_ROW = 'progress';
const ACK_TIMEOUT_MS = 15_000;
/**
 * Lượt chat không nghe gì từ BE bấy lâu (BE tự báo `timeout` sau `answer_wait_ms` = 3 phút) → thôi chờ, ô hỏi rảnh lại. Sự kiện tới máy
 * lúc đang rớt mạng / BE khởi động lại giữa lượt thì không bao giờ tới — trước đây ô hỏi kẹt "đang bận" tới khi khởi động lại daemon.
 */
const TURN_SILENCE_MS = 240_000;
/** Còn câu hỏi ghim → hỏi BE định kỳ câu nào đã đóng (trả lời trên web / máy khác, hết hạn) để bỏ nút. */
const QUESTION_CHECK_MS = 60_000;
/** BE mở phiên với nhà cung cấp giọng nói rồi mới báo `ready` — quá lâu thì coi như hỏng. */
const VOICE_READY_TIMEOUT_MS = 20_000;
const VOICE_IN_RATE = 16_000;
const VOICE_OUT_RATE = 24_000;
const TIMED_OUT_REASONS = new Set(['idle_timeout', 'max_duration']);
/** Chế độ ghi (BE cũ): 16 kHz mono, tối thiểu 0,6 s, tối đa ~75 s (BE nhận tối đa 2,5 MB). */
const RECORD_RATE = 16_000;
const MIN_RECORD_BYTES = RECORD_RATE * 2 * 0.6;
const MAX_RECORD_BYTES = 2_400_000;
const STT_TIMEOUT_MS = 60_000;
/** Im lặng (không ai nói, bot không nói) quá lâu → tự kết thúc; đang chờ agent trả lời thì nới. */
const VOICE_IDLE_MS = 60_000;
const VOICE_AWAIT_MS = 180_000;
const VOICE_IDLE_CHECK_MS = 5_000;

/** PCM16 mono → tệp WAV trong bộ nhớ. */
export function pcmToWav(pcm, rate = RECORD_RATE) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

/** Mã lỗi BE (DeviceChatError) → khoá chữ. */
const ERROR_TEXT = {
  busy: MascotText.ASK_ERR_BUSY,
  too_long: MascotText.ASK_ERR_TOO_LONG,
  not_understood: MascotText.ASK_ERR_NOT_UNDERSTOOD,
  disabled: MascotText.ASK_ERR_DISABLED,
  empty: MascotText.ASK_ERR_NOT_UNDERSTOOD,
  no_question: MascotText.ASK_ERR_NO_QUESTION,
  invalid_answer: MascotText.ASK_ERR_INVALID_ANSWER,
  cancelled: MascotText.ASK_CANCELLED,
};

const NOTIFY_LABEL = { [NotifyKind.DONE]: MascotText.NOTIFY_DONE, [NotifyKind.FAILED]: MascotText.NOTIFY_FAILED, [NotifyKind.NEEDS_YOU]: MascotText.NOTIFY_NEEDS_YOU };
/** `kind` câu hỏi có cấu trúc của BE (DeviceDirectQuestionKind). */
export const QuestionKind = Object.freeze({ CHOICE: 'choice', FORM: 'form', TEXT: 'text' });
/** id nút "Bỏ qua" của trường không bắt buộc trong biểu mẫu. */
export const FORM_SKIP_ID = '__skip__';

/** Link mo tren trinh duyet khi chu may bam vao thong bao phien lam viec. */
export function webUrlForSession(sessionId, serverUrl = '') {
  if (!sessionId) return null;
  let base = 'https://app.aivin.vn';
  if (serverUrl) {
    try {
      const u = new URL(serverUrl);
      const host = ['api.aivin.vn', 'beta-api.aivin.vn'].includes(u.hostname.toLowerCase())
        ? 'app.aivin.vn'
        : u.hostname.replace(/-api\./, '.').replace(/^api\./, '');
      const proto = u.protocol === 'wss:' ? 'https:' : u.protocol === 'ws:' ? 'http:' : u.protocol;
      base = `${proto}//${host}${u.port && host !== 'app.aivin.vn' ? `:${u.port}` : ''}`;
    } catch {}
  }
  return `${base}/?session_id=${encodeURIComponent(sessionId)}`;
}

export { safeWebUrl };
/** Icon mặc định của nút link theo loại địa chỉ. */
const LINK_SCHEME_ICONS = Object.freeze({ https: 'external-link', http: 'external-link', tel: 'phone', mailto: 'mail', sms: 'message-square' });
const SEEN_NOTIFY_MAX = 50;
/** Tệp thả vào bot chờ đi kèm một câu, tối đa (cửa sổ cũng đọc qua config.json: thùng đầy thì từ chối ngay lúc kéo tới). */
export const MAX_ATTACH = 10;
/** Câu hỏi chờ tối đa; quá thì bỏ câu cũ nhất sau câu đang hiện nút. */
const MAX_PENDING = 20;

/**
 * `socket()`: socket `/device` hiện tại (có thể chưa nối). `send(cmd)`: gửi lệnh cho cửa sổ linh vật. `lang`: ngôn ngữ chữ hiện ra.
 * `onAlert({ kind, text })`: báo chủ động / Aivin hỏi lại → linh vật bật bong bóng + trạng thái (kind = NotifyKind).
 * `onPending(on)`: có / hết câu hỏi đang chờ chủ máy trả lời. `micBusy()`: mic đang dùng cho việc khác (ghi biên bản họp) → không mở nói chuyện.
 *
 * Câu hỏi đang chờ (`needs_input` của lượt chat, hoặc báo chủ động kèm câu hỏi): thẻ chọn → nút trong ô hỏi (`ask_choices`); bấm nút
 * (`choose`) hoặc gõ (`reply`) → `device:chat` kèm `session_id` + `reply_id` — BE trả lời đúng câu hỏi đó rồi theo dõi câu trả lời kế.
 * Nhiều việc cùng hỏi → xếp hàng theo thứ tự đến: nút là của câu đầu hàng, dòng của nó ghi "(còn N câu hỏi nữa)"; trả lời xong thì câu
 * kế lên đầu (dòng + nút mới, ô vẫn ghim). Cùng `reply_id` hỏi lại → cập nhật tại chỗ, không xếp thêm.
 * Biểu mẫu (`kind: form`): hỏi lần lượt từng trường trong ô hỏi (trường có lựa chọn → nút, không bắt buộc → thêm nút "Bỏ qua"), đủ thì gửi
 * một lần `fields` (+ `text` = giá trị khi chỉ một trường — BE cũ chưa nhận `fields` vẫn hiểu). BE từ chối → hỏi lại từ trường đầu.
 */
export function createMascotChat({
  socket, send, lang, timers = { setTimeout, clearTimeout }, now = Date.now, onAlert = () => {}, onPending = () => {}, micBusy = () => false, onWorkDir = () => {},
  serverUrl = '', notifyFreq = 1, surface = null, notices = true, fetchImage = (url) => fetchMascotImage(url, { serverUrl }), renderDiagramImage = (source) => renderDiagram(source), openToolWindow = openWebview,
}) {
  let currentLang = lang || 'vi';
  const t = (key, vars) => mascotText(currentLang, key, vars);
  let current = null;
  let currentNotifyFreq = Number.isInteger(notifyFreq) ? notifyFreq : 1;
  let currentSessionId = null;
  /** Phiên chat mở từ máy này (ô hỏi / nói chuyện) trong lần chạy daemon này — mức báo Mid nhận báo của các phiên đó ("việc trên máy"). */
  const deviceSessions = new Set();
  const noteDeviceSession = (id) => {
    if (typeof id !== 'string' || !id) return;
    deviceSessions.add(id);
    if (deviceSessions.size > SEEN_NOTIFY_MAX) deviceSessions.delete(deviceSessions.values().next().value);
  };
  /** Năng lực BE (ack của HELLO, `setServerFeatures`): hộp báo + kiểm câu hỏi, dừng lượt, chat mới. */
  /** Nơi gửi câu (`surface` của BE): có thì BE dùng phiên + lượt chạy riêng, không lẫn với ô hỏi của linh vật. */
  const surfaceField = () => (surface ? { surface } : {});
  const features = { inbox: false, cancel: false, newChat: false, parallel: false };
  /** Câu hỏi đang chờ theo thứ tự đến: `{ session_id, reply_id, kind, options, text }`; đầu hàng = câu đang có nút. */
  const queue = [];
  /** Nút mở tệp / thư mục trên máy (`links[].path`): cửa sổ chỉ cầm mã `local:<id>`, daemon tra ra đường dẫn rồi kiểm (localOpen.mjs). */
  const localLinks = createLocalLinkRegistry();
  const head = () => queue[0] || null;
  const seenNotify = new Set();
  /** Tệp thả vào bot, chờ đi kèm câu kế tiếp. */
  const files = [];
  /** Tệp đang chờ → cửa sổ: số tệp (thùng trong tay bot + huy hiệu) + chip từng tệp trên dòng nhập (icon / màu theo loại, nút × để bỏ). */
  const syncFiles = () => send({ t: AskCommand.FILES, n: files.length, files: [...(workDir ? [workDirChip()] : []), ...files.map((f) => fileChip(f))] });
  /**
   * Thư mục làm việc ("Làm việc ở đây với AIVIN Bot"): đi kèm MỌI câu (`working_dir`, BE đưa vào ngữ cảnh của agent, không hiện trong chat) tới khi
   * chủ máy bấm × trên chip. Không tính vào `n` — `n` là số tệp chờ gửi (nút gửi không có chữ, thùng trong tay bot).
   */
  let workDir = null;
  const workDirChip = () => {
    const chip = fileChip(workDir, { dir: () => true });
    return { ...chip, name: t(MascotText.ASK_WORKDIR_CHIP, { name: chip.name || workDir }), pinned: true, detach_tip: t(MascotText.ASK_WORKDIR_DETACH) };
  };
  /** Thư mục đang mở trong Explorer của câu gửi từ khung trong Explorer —chỉ cho đúng câu đó (`replyAt`). */
  let placeDir = null;
  const workContext = () => (placeDir || workDir ? { working_dir: placeDir || workDir } : {});
  /** Cửa sổ chủ máy đang dùng khi hỏi (mascot/index.mjs `userWindow`) của lượt / cuộc nói chuyện gần nhất, hoặc null. */
  let target = null;
  const context = () => (target ? { context: { window: target } } : {});

  /**
   * Câu hỏi đang chờ: dòng câu hỏi (id `q-<reply_id>`, cửa sổ dựng lại thì daemon gửi lại) + nút lựa chọn, rồi ghim ô hỏi — ô tự bật ra
   * (không lấy bàn phím) và ở đó tới khi trả lời. Không phải câu hỏi (thiếu reply_id) → chỉ là một dòng chữ.
   */
  const questionRow = (q, more = 0) => row(ChatRole.ASSISTANT, more ? `${q.text}\n${t(MascotText.ASK_QUEUED, { n: more })}` : q.text, `${QUESTION_ROW}${q.reply_id}`, { ...(q.url ? { url: q.url } : {}), ...(q.links ? { links: q.links } : {}), ...(q.blocks ? { blocks: q.blocks } : {}) });
  /** Dòng + nút của câu đầu hàng, rồi ghim ô hỏi (gửi lại được — cửa sổ cập nhật dòng theo id). */
  const showHead = () => {
    const q = head();
    questionRow(q, queue.length - 1);
    if (q.fields) promptField(q);
    else showChoices(q.options, q.multiple);
    send({ t: AskCommand.PIN, on: true });
  };
  /** Icon của lựa chọn: tên Lucide (như thẻ chọn trên web) → hình để cửa sổ vẽ; emoji giữ nguyên; tên lạ → không icon. */
  const choiceIcon = (icon) => {
    if (typeof icon !== 'string' || !icon) return {};
    const iconPath = lucidePath(icon);
    if (iconPath) return { icon_path: iconPath };
    return /\p{Extended_Pictographic}/u.test(icon) ? { icon } : {};
  };
  /**
   * Nút lựa chọn: `multiple` = câu chọn nhiều (cửa sổ cho tích nhiều mục rồi xác nhận); `icon` của mục (nếu có) đi kèm để hiện cuối nút.
   * `hint`: gợi ý mờ trong ô nhập cho câu / trường đang hỏi (gợi ý nhập của trường biểu mẫu) — lần gửi nút kế (kể cả bỏ nút) thay / xoá nó.
   */
  const showChoices = (options, multiple = false, hint = '') => send({
    t: AskCommand.CHOICES, multiple, ...(hint ? { hint } : {}),
    options: options.map((o) => ({ id: String(o.id), text: String(o.text), ...choiceIcon(o.icon) })),
  });
  const setPending = (sessionId, question, text, url = null, payload = null) => {
    if (!question?.reply_id) return answerLine(ChatRole.ASSISTANT, text, undefined, payload, url ? { url } : {});
    const blocks = readBlocks(payload);
    const entry = { session_id: sessionId, reply_id: question.reply_id, kind: question.kind, options: Array.isArray(question.options) ? question.options : [], multiple: question.multiple === true, buttonsOnly: question.buttons_only === true, text, ...(url ? { url } : {}), ...linkButtons(payload), ...(blocks ? { blocks } : {}) };
    // Ảnh tải xong sau khi câu hỏi đã hiện: cập nhật dòng câu hỏi (cửa sổ dựng lại cũng nhận bản có ảnh).
    if (blocks) whenImagesLoaded(blocks, (loaded) => {
      entry.blocks = loaded;
      if (head() === entry) questionRow(entry, queue.length - 1);
    });
    const fields = question.kind === QuestionKind.FORM && Array.isArray(question.fields) ? question.fields.filter((f) => f?.name) : [];
    if (fields.length) Object.assign(entry, { fields, values: {}, step: 0 });
    const at = queue.findIndex((q) => q.reply_id === entry.reply_id);
    if (at >= 0) {
      // BE gửi lại cùng câu hỏi (nối lại / báo chủ động): giữ các trường đã điền.
      // Đang gửi trường cuối (step đã qua hết) / số trường đổi → hỏi lại từ đầu.
      const old = queue[at];
      if (entry.fields && old.fields && old.step < entry.fields.length) Object.assign(entry, { values: old.values, step: old.step });
      queue[at] = entry;
      return at === 0 ? showHead() : undefined;
    }
    if (queue.length >= MAX_PENDING) queue.splice(1, 1);
    queue.push(entry);
    watchQuestions();
    // Câu xếp sau: hiện ngay một dòng thường để chủ máy biết; câu đầu hàng ghi thêm số câu còn chờ.
    if (queue.length > 1) row(ChatRole.ASSISTANT, text);
    showHead();
    if (queue.length === 1) onPending(true);
  };
  /** Câu hỏi `replyId` đã xong (trả lời được / hết hạn): bỏ khỏi hàng; là câu đầu thì đưa câu kế lên, hết hàng thì bỏ nút + ghim. */
  const resolve = (replyId) => {
    const at = queue.findIndex((q) => q.reply_id === replyId);
    if (at < 0) return;
    const [done] = queue.splice(at, 1);
    // Dòng câu vừa xong bỏ "(còn N câu hỏi nữa)" — câu kế hiện dòng riêng ở cuối.
    if (at === 0) questionRow(done);
    if (queue.length) return showHead();
    send({ t: AskCommand.CHOICES, options: [] });
    send({ t: AskCommand.PIN, on: false });
    onPending(false);
  };

  // ---- Biểu mẫu: từng trường một (`q.fields`, `q.values`, `q.step`) ----
  /** Nút của trường: lựa chọn của biểu mẫu; có/không; giá trị điền sẵn thành nút giữ nguyên (`value` = giá trị thật gửi đi). */
  function fieldOptions(f) {
    const options = Array.isArray(f.options) ? f.options : [];
    if (f.type === 'boolean') return [{ id: 'true', text: t(MascotText.FORM_YES) }, { id: 'false', text: t(MascotText.FORM_NO) }];
    if (!options.length && typeof f.default_value === 'string' && f.default_value) return [{ id: f.default_value, text: t(MascotText.FORM_KEEP, { value: f.default_value }) }];
    return options;
  }
  /** Dòng hỏi trường hiện tại (id mang tiền tố câu hỏi — cửa sổ dựng lại thì hiện lại đúng trường đang hỏi) + nút của trường. */
  function promptField(q) {
    const f = q.fields[q.step];
    const total = q.fields.length;
    const options = fieldOptions(f);
    // Một trường bắt buộc không có lựa chọn: câu hỏi đã đủ, không cần dòng tên trường.
    // Dòng trường: tên trường đậm (`field`), bên dưới một dòng phụ nhạt "Bước 1/3 · Không bắt buộc" (`sub`) — không nhồi ngoặc vào câu.
    // Gợi ý nhập (`placeholder`) hiện mờ trong ô nhập (`hint` của nút), không nằm trong bong bóng.
    if (total > 1 || options.length || !f.required) {
      const sub = [total > 1 ? t(MascotText.FORM_STEP, { n: q.step + 1, total }) : '', f.required ? '' : t(MascotText.FORM_OPTIONAL)].filter(Boolean).join(' · ');
      row(ChatRole.ASSISTANT, String(f.label || f.name), `${QUESTION_ROW}${q.reply_id}-${q.step}`, { field: true, ...(sub ? { sub } : {}) });
    }
    const hint = typeof f.placeholder === 'string' ? f.placeholder.trim() : '';
    showChoices(f.required ? options : [...options, { id: FORM_SKIP_ID, text: t(MascotText.FORM_SKIP) }], false, hint);
  }
  /** Ghi giá trị trường hiện tại (`null` = bỏ qua) → trường kế, hoặc gửi cả biểu mẫu một lần. */
  async function fillField(q, value, shown) {
    const last = q.step === q.fields.length - 1;
    // Đang bận: không ghi trường cuối — bấm / gõ lại được, không phải điền lại từ đầu.
    if (last && refuseBusy()) return;
    row(ChatRole.USER, shown);
    if (value !== null) q.values[q.fields[q.step].name] = value;
    q.step += 1;
    if (!last) return promptField(q);
    showChoices([]);
    const { fields, values } = q;
    // Một trường: `text` = giá trị (BE chưa nhận `fields` vẫn gán vào trường đó); nhiều trường: tóm tắt cho lịch sử chat.
    const text = fields.length === 1 ? values[fields[0].name] || '' : fields.filter((f) => f.name in values).map((f) => `${f.label || f.name}: ${values[f.name]}`).join('\n');
    await turn(text, null, { session_id: q.session_id, reply_id: q.reply_id, fields: values }, undefined);
    // Không gửi được / BE từ chối mà câu hỏi còn đó → hỏi lại từ trường đầu.
    if (head() === q) {
      Object.assign(q, { values: {}, step: 0 });
      promptField(q);
    }
  }
  /** Chữ gõ cho trường hiện tại: trường có lựa chọn phải khớp tên một nút (hoặc "Bỏ qua" khi không bắt buộc). */
  function typeField(q, answer) {
    if (q.step >= q.fields.length) return refuseBusy();
    const f = q.fields[q.step];
    const options = fieldOptions(f);
    const key = answer.toLowerCase();
    if (!f.required && key === t(MascotText.FORM_SKIP).toLowerCase()) return fillField(q, null, t(MascotText.FORM_SKIP));
    // Chỉ biểu mẫu có lựa chọn thật / có-không mới bắt khớp; nút "giữ giá trị" không cấm gõ giá trị khác.
    if (!options.length || f.allow_custom === true || (f.default_value && f.type !== 'boolean' && !f.options?.length)) {
      const picked = options.find((o) => String(o.text).trim().toLowerCase() === key);
      return picked ? fillField(q, String(picked.id), String(picked.text)) : fillField(q, answer, answer);
    }
    const match = options.find((o) => String(o.text).trim().toLowerCase() === key || String(o.id).toLowerCase() === key);
    if (match) return fillField(q, String(match.id), String(match.text));
    row(ChatRole.USER, answer);
    row(ChatRole.ERROR, t(MascotText.ASK_ERR_INVALID_ANSWER));
  }
  /** Nút của trường hiện tại. */
  function chooseField(q, id) {
    // Biểu mẫu đang gửi (đã điền hết, chờ ack): chưa có trường nào để chọn.
    if (q.step >= q.fields.length) return refuseBusy();
    const f = q.fields[q.step];
    if (id === FORM_SKIP_ID && !f.required) return fillField(q, null, t(MascotText.FORM_SKIP));
    const option = fieldOptions(f).find((o) => String(o.id) === String(id));
    return option ? fillField(q, String(option.id), String(option.text)) : undefined;
  }

  const row = (role, text, id = `${role}-${randomUUID()}`, extra = {}) => {
    const { url, ...rest } = extra;
    const safe = url === undefined ? null : safeWebUrl(url);
    return send({ t: AskCommand.CHAT, role, id, text, ...rest, ...(safe ? { url: safe } : {}) });
  };
  /**
   * Nút mở link dưới câu trả lời: nút mở trang của câu trả lời (`links`), và "Xem trên Aivin" khi có thành phần ô hỏi không vẽ được (`rich`:
   * bảng, biểu đồ, sơ đồ, thẻ, ảnh, công cụ — chữ chỉ còn nhãn). Link không phải http(s) bị bỏ.
   */
  const linkButtons = (payload) => {
    const web = payload?.session_id ? safeWebUrl(webUrlForSession(payload.session_id, serverUrl)) : null;
    const links = (Array.isArray(payload?.links) ? payload.links : []).map((l) => {
      // (18/11/2026) Tệp / thư mục TRÊN MÁY (thẻ duyệt việc lập trình: thư mục dự án, TEST_CHECK.md): chỉ khi đường dẫn có thật trên máy này.
      if (typeof l?.path === 'string' && l.path) {
        const target = localOpenTarget(l.path);
        if (!target) return { text: '', url: null };
        const icon = lucidePath(l?.icon) || lucidePath(target.kind === LocalOpenKind.FOLDER ? 'folder-open' : 'file-text') || lucidePath('folder');
        return { text: typeof l?.text === 'string' ? l.text.trim() : '', url: `${LOCAL_LINK_PREFIX}${localLinks.register(target.path)}`, icon_path: icon };
      }
      const url = l?.web === true ? web : safeLinkUrl(l?.url);
      const scheme = String(url || '').split(':')[0].toLowerCase();
      return { text: typeof l?.text === 'string' ? l.text.trim() : '', url, icon_path: lucidePath(l?.icon) || lucidePath(LINK_SCHEME_ICONS[scheme] || LINK_SCHEME_ICONS.https) };
    }).filter((l) => l.text && l.url);
    if (web && payload?.rich) links.push({ text: t(MascotText.ASK_OPEN_WEB), url: web, icon_path: lucidePath(LINK_SCHEME_ICONS.https) });
    return links.length ? { links } : {};
  };
  const readBlocks = (payload) => normalizeBlocks(payload?.blocks, {
    t, lang: currentLang, sessionId: payload?.session_id, webUrl: payload?.session_id ? safeWebUrl(webUrlForSession(payload.session_id, serverUrl)) : null,
  });
  /** "Chat mới" trong lúc ảnh còn đang tải: dòng cũ không được hiện lại. */
  let chatEpoch = 0;
  /**
   * Tải ảnh của các khối rồi gọi `show(khối đã gắn tệp)` — dòng đã hiện ngay với ô xám chờ ảnh, không để câu trả lời chờ mạng. Không có ảnh thì không gọi.
   */
  const whenImagesLoaded = (blocks, show) => {
    const urls = imageUrlsOf(blocks);
    if (!urls.length) return;
    const epoch = chatEpoch;
    const load = (key) => {
      const source = diagramSourceOf(key);
      return source === null ? fetchImage(key) : renderDiagramImage(source);
    };
    void Promise.all(urls.map((u) => Promise.resolve(load(u)).catch(() => null))).then((paths) => {
      if (epoch === chatEpoch) show(withImageFiles(blocks, new Map(urls.map((u, i) => [u, paths[i]]))));
    });
  };
  /**
   * Dòng câu trả lời kèm nút mở link và bảng / thẻ / ảnh (`payload.blocks`). `peek`: lượt chủ máy vừa hỏi — bong bóng không hiện được bảng nên tự mở ô hỏi
   * (không lấy bàn phím); báo chủ động thì không bật ô to lên giữa màn hình. Tải xong ảnh thì gửi lại đúng dòng đó.
   */
  const answerLine = (role, text, id, payload, { peek = false, ...extra } = {}) => {
    const rowId = id || `${role}-${randomUUID()}`;
    // `more` + `full` cho khung trong File Explorer: đủ chỗ hiện nguyên câu trả lời (ô hỏi vẫn dùng bản ngắn).
    const full = typeof payload?.full === 'string' ? payload.full.trim() : '';
    const base = { ...extra, ...linkButtons(payload), ...(payload?.more ? { more: true } : {}), ...(full ? { full } : {}) };
    const blocks = readBlocks(payload);
    if (!blocks) return row(role, text, rowId, base);
    row(role, text, rowId, { ...base, blocks, ...(peek ? { peek: true } : {}) });
    whenImagesLoaded(blocks, (loaded) => row(role, text, rowId, { ...base, blocks: loaded }));
  };
  /** Câu trả lời chỉ có bảng / thẻ / ảnh: vẫn cần một dòng chữ cho ô hỏi + bong bóng + báo xong. */
  const answerText = (text, payload) => text || (readBlocks(payload) ? t(MascotText.ASK_RESULT) : '');
  /** `cancel`: BE dừng được lượt này → cửa sổ đổi nút mic thành nút dừng. */
  const setBusy = (busy) => send({ t: AskCommand.BUSY, busy, ...(busy && features.cancel ? { cancel: true } : {}) });
  const errorText = (code) => t(ERROR_TEXT[code] || MascotText.ASK_ERR_FAILED);
  /** Dòng chữ chạy của câu trả lời đang viết (id + chữ tới lúc đó) — câu chốt thay vào đúng dòng này. */
  let streaming = null;
  /** Lượt đã thôi chờ (hết TURN_SILENCE_MS): câu trả lời tới muộn vẫn hiện, không làm gì lượt đang chạy. */
  let stale = null;
  let silenceTimer = null;
  const armSilence = () => {
    timers.clearTimeout(silenceTimer);
    const id = current;
    silenceTimer = timers.setTimeout(() => {
      if (current !== id) return;
      stale = id;
      if (streaming) row(ChatRole.ASSISTANT, streaming.text, streaming.id);
      streaming = null;
      finish();
      row(ChatRole.ASSISTANT, t(MascotText.ASK_NO_REPLY));
    }, TURN_SILENCE_MS);
    silenceTimer?.unref?.();
  };
  const finish = () => {
    timers.clearTimeout(silenceTimer);
    current = null;
    row(ChatRole.PROGRESS, '', PROGRESS_ROW, { remove: true });
    setBusy(false);
    send({ t: AskCommand.STATUS, text: '' });
  };

  /** Lỗi "không biết sự kiện" từ BE cũ: socket.io không ack → hết giờ. Phân biệt bằng việc máy vẫn nối. */
  const failedSend = (e) => (String(e?.message || '').includes('timed out') ? t(MascotText.ASK_ERR_UNSUPPORTED) : t(MascotText.ASK_ERR_FAILED));
  /**
   * Đang chờ lượt trước / đang nói chuyện → không gửi, nhưng báo trong ô hỏi (trước đây bấm nút trả lời giữa cuộc nói chuyện thì không có
   * gì xảy ra). Câu gõ / nút vẫn còn đó để làm lại.
   */
  const refuseBusy = () => {
    if (!current && !call) return false;
    send({ t: AskCommand.STATUS, text: t(call ? MascotText.ASK_BUSY_VOICE : MascotText.ASK_ERR_BUSY) });
    return true;
  };

  /**
   * Một lượt `device:chat`: `shown` = dòng người dùng hiện ra (null = đã hiện rồi, như các trường biểu mẫu), `extra` = trả lời câu hỏi
   * (`session_id`, `reply_id`, `option_ids` / `fields`).
   * `window` (câu gõ / nói từ ô hỏi) đi kèm thành `context.window` — BE nói cho agent biết "cái này" là cửa sổ nào; câu không đến từ ô hỏi
   * (lượt sau họp) thì không có. Bấm nút trả lời giữ cửa sổ của câu trước (`undefined`).
   */
  async function turn(text, shown, extra, window) {
    // Câu hỏi MỚI trong lúc lượt trước còn chạy: BE mới nhận chạy song song ở phiên riêng thay vì bắt chờ (04/11/2026).
    if (current && !call && features.parallel && shown !== null && !extra?.reply_id && !extra?.session_id) return parallelTurn(text, shown, window);
    if (refuseBusy()) return;
    if (window !== undefined) target = window;
    const s = socket();
    if (shown !== null) row(ChatRole.USER, shown);
    if (!s?.connected) return row(ChatRole.ERROR, t(MascotText.ASK_OFFLINE));
    const id = `ask-${randomUUID()}`;
    current = id;
    answering = extra?.reply_id || null;
    streaming = null;
    setBusy(true);
    row(ChatRole.PROGRESS, t(MascotText.ASK_THINKING), PROGRESS_ROW, { typing: true });
    if (extra?.session_id) { currentSessionId = extra.session_id; noteDeviceSession(extra.session_id); }
    // Chụp trước lần chờ đầu tiên: `replyAt` trả `placeDir` về ngay sau đó.
    const work = workContext();
    let ack;
    try {
      // `stream`: xin chữ chạy của câu trả lời (`delta`); `links` / `blocks`: hiện được nút mở link, bảng, thẻ, ảnh — BE cũ bỏ qua các trường này.
      ack = await s.timeout(ACK_TIMEOUT_MS).emitWithAck(DeviceEvent.CHAT, { text, request_id: current, stream: true, links: true, blocks: true, ...surfaceField(), ...context(), ...work, ...extra });
      if (ack?.session_id) { currentSessionId = ack.session_id; noteDeviceSession(ack.session_id); }
    } catch (e) {
      answering = null;
      finish();
      return row(ChatRole.ERROR, failedSend(e));
    }
    answering = null;
    if (!ack?.ok) {
      finish();
      // BE còn chạy lượt mà máy không còn nhớ (bot vừa khởi động lại / đã thôi chờ) → giao câu mới chạy song song, không báo lỗi.
      if (ack?.error === 'busy' && features.parallel && shown !== null && !extra?.reply_id && !extra?.session_id) return sendParallel(text, window, work);
      // Câu hỏi đã hết hạn / có người trả lời ở nơi khác → bỏ nút; trả lời sai dạng → giữ để chọn lại.
      if (extra.reply_id && ack?.error !== 'invalid_answer') resolve(extra.reply_id);
      return row(ChatRole.ERROR, errorText(ack?.error));
    }
    if (extra.reply_id) resolve(extra.reply_id);
    // Sự kiện có thể tới trước ack — lượt đã xong thì không hẹn giờ nữa.
    if (current === id) armSilence();
  }

  /**
   * Việc giao thêm (song song với lượt đang chạy): không chiếm ô hỏi — lượt chính vẫn hiện chữ chạy / câu trả lời của nó. Kết quả việc
   * này tới bằng báo chủ động (`device:notify`, như việc giao trên web) nên không cần theo dõi sự kiện của nó ở đây.
   */
  async function parallelTurn(text, shown, window) {
    row(ChatRole.USER, shown);
    return sendParallel(text, window, workContext());
  }

  /** Gửi việc song song; dòng câu hỏi của chủ máy đã hiện sẵn. */
  async function sendParallel(text, window, work) {
    const s = socket();
    if (!s?.connected) return row(ChatRole.ERROR, t(MascotText.ASK_OFFLINE));
    try {
      const ack = await s.timeout(ACK_TIMEOUT_MS).emitWithAck(DeviceEvent.CHAT, {
        text, request_id: `ask-par-${randomUUID()}`, parallel: true, links: true, blocks: true, ...surfaceField(), ...(window ? { context: { window } } : context()), ...work,
      });
      if (!ack?.ok) return row(ChatRole.ERROR, errorText(ack?.error));
      if (ack.session_id) noteDeviceSession(ack.session_id);
      row(ChatRole.ASSISTANT, t(MascotText.ASK_PARALLEL_SENT), `${ChatRole.ASSISTANT}-${randomUUID()}`);
    } catch (e) {
      row(ChatRole.ERROR, failedSend(e));
    }
  }

  /** Tệp / thư mục thả vào bot: giữ tới câu gõ kế tiếp (tối đa MAX_ATTACH), hiện thành chip đính kèm trên dòng nhập (không phải dòng chat). */
  function attach(paths) {
    for (const f of paths || []) if (typeof f === 'string' && f && !files.includes(f) && files.length < MAX_ATTACH) files.push(f);
    // Cửa sổ đã tự cộng số tệp lúc thả — luôn báo lại số thật (trùng / quá giới hạn bị bỏ).
    syncFiles();
  }

  /** Bấm × trên chip: bỏ tệp đó khỏi lượt kế tiếp. */
  function detach(file) {
    const at = files.indexOf(file);
    if (at < 0) {
      if (file === workDir) setWorkDir(null);
      return;
    }
    files.splice(at, 1);
    syncFiles();
  }

  /** Đặt / bỏ thư mục làm việc. `quiet`: khôi phục lúc daemon khởi động — không báo, không lưu lại. */
  function setWorkDir(dir, { quiet = false } = {}) {
    workDir = dir || null;
    syncFiles();
    if (quiet) return;
    onWorkDir(workDir);
    send({ t: AskCommand.STATUS, text: workDir ? t(MascotText.ASK_WORKDIR_SET, { path: workDir }) : t(MascotText.ASK_WORKDIR_CLEARED) });
  }

  /** Thư mục được chọn không dùng được (ngoài quyền và chủ máy không đồng ý, ổ mạng, không còn tồn tại). */
  function workDirDenied(dir) {
    send({ t: AskCommand.STATUS, text: t(MascotText.ASK_WORKDIR_DENIED, { path: dir }) });
  }

  /** Câu hỏi mới như chủ máy gõ (luôn vào phiên riêng của máy, kể cả khi đang có câu hỏi chờ). */
  async function ask(text, window = null) {
    const question = String(text || '').trim();
    if (question) await turn(question, question, {}, window);
  }

  /**
   * Chủ máy gõ trong ô hỏi: đang có câu hỏi chờ → là câu trả lời (khớp tên một nút thì như bấm nút); không thì hỏi mới. Có tệp vừa thả
   * vào bot → đường dẫn đi kèm cuối câu (agent dùng công cụ tệp của máy để đọc / chuyển).
   */
  async function reply(text, window = null) {
    const answer = String(text || '').trim();
    const pending = head();
    // Biểu mẫu đang hỏi một trường mà chủ máy vừa chọn / thả tệp: ĐƯỜNG DẪN chính là câu trả lời của trường đó (14/11/2026 — câu hỏi
    // "tệp nguồn nằm ở đâu" trước đây chỉ có ô gõ chữ, chọn tệp xong lại thành một câu chat rời, biểu mẫu vẫn đứng chờ).
    if (files.length && pending?.fields && pending.step < pending.fields.length) {
      if (refuseBusy()) return;
      const sent = files.splice(0);
      syncFiles();
      const value = [sent.join('\n'), answer].filter(Boolean).join('\n');
      const shown = [...sent.map((f) => fileChip(f).name || f), answer].filter(Boolean).join(' · ');
      return fillField(pending, value, shown);
    }
    if (files.length) {
      if (refuseBusy()) return;
      const sent = files.splice(0);
      syncFiles();
      const shown = answer || t(MascotText.ASK_FILES_DEFAULT);
      const body = `${shown}\n\n${t(MascotText.ASK_FILES_LABEL)}\n${sent.map((f) => `- ${f}`).join('\n')}`;
      return turn(body, shown, pending && !pending.buttonsOnly ? { session_id: pending.session_id, reply_id: pending.reply_id } : {}, window);
    }
    if (!answer) return;
    if (!pending) return ask(answer, window);
    if (pending.fields) return typeField(pending, answer);
    const byText = (s) => pending.options.find((o) => String(o.text).trim().toLowerCase() === s.toLowerCase());
    // Chọn nhiều: gõ tên các mục cách nhau dấu phẩy — khớp hết mới tính như tích các nút đó.
    const matches = (pending.multiple ? answer.split(/\s*[,;]\s*/).filter(Boolean) : [answer]).map(byText);
    const ids = matches.every(Boolean) ? [...new Set(matches.map((o) => String(o.id)))] : [];
    // Câu chỉ nhận nút (việc chờ duyệt của kênh canh): chữ không khớp nút là câu hỏi mới, nút vẫn ở đó — không chặn ô hỏi tới khi bấm hết hàng.
    if (pending.buttonsOnly && !ids.length) return ask(answer, window);
    await turn(answer, answer, { session_id: pending.session_id, reply_id: pending.reply_id, ...(ids.length ? { option_ids: ids } : {}) }, window);
  }

  /**
   * Câu gõ ở khung trong Explorer: thư mục đang mở = `working_dir`, tệp đang chọn đi kèm như tệp thả vào bot. Đang điền biểu mẫu thì không
   * đính (tệp đính sẽ thành câu trả lời của trường). `reply` dựng xong gói gửi trước lần chờ đầu tiên nên trả `placeDir` về ngay được.
   */
  function replyAt(text, window, { folder = null, files: picked = [] } = {}) {
    if (picked.length && !head()?.fields) attach(picked);
    placeDir = folder;
    try {
      return reply(text, window);
    } finally {
      placeDir = null;
    }
  }

  /** Bấm một nút lựa chọn (`id`), hoặc xác nhận các mục đã tích của câu chọn nhiều (`ids`). */
  async function choose(id) {
    const pending = head();
    if (pending?.fields) return Array.isArray(id) ? undefined : chooseField(pending, id);
    const ids = [...new Set((Array.isArray(id) ? id : [id]).map(String))];
    const picked = ids.map((x) => pending?.options.find((o) => String(o.id) === x));
    if (!ids.length || picked.some((o) => !o) || (ids.length > 1 && !pending.multiple)) return;
    await turn('', picked.map((o) => String(o.text)).join(', '), { session_id: pending.session_id, reply_id: pending.reply_id, option_ids: ids }, undefined);
  }

  /** Sự kiện của lượt đang hỏi (sự kiện của câu cũ / máy khác cùng phòng bị bỏ qua). */
  function onChatEvent(payload) {
    if (!payload) return;
    const mine = payload.request_id === current || (stale && payload.request_id === stale);
    // Sự kiện của lượt thuộc nơi khác (khung Explorer dùng chung socket) không đổi phiên hiện tại của chat này.
    if (mine && payload.session_id) currentSessionId = payload.session_id;
    if (stale && payload.request_id === stale && stale !== current) return lateEvent(payload);
    if (payload.request_id !== current) return;
    noteDeviceSession(payload.session_id);
    received(payload.notice_id);
    armSilence();
    const text = answerText(typeof payload.text === 'string' ? payload.text : '', payload);
    if (payload.kind === ChatEventKind.PROGRESS) return row(ChatRole.PROGRESS, text, PROGRESS_ROW);
    if (payload.kind === ChatEventKind.DELTA) {
      if (!text) return;
      // Chữ đầu tiên tới: thôi "Đang nghĩ…", câu trả lời hiện dần (nhạt hơn tới khi chốt).
      if (!streaming) { streaming = { id: `${ChatRole.ASSISTANT}-${randomUUID()}` }; row(ChatRole.PROGRESS, '', PROGRESS_ROW, { remove: true }); }
      streaming.text = text;
      return row(ChatRole.ASSISTANT, text, streaming.id, { partial: true });
    }
    const streamed = streaming;
    streaming = null;
    finish();
    // Câu chốt (bản rút gọn) thay đúng dòng chữ chạy; hết giờ chờ thì giữ phần đã viết; câu hỏi / lỗi thì bỏ dòng dở.
    const answerRow = streamed?.id;
    if (streamed && payload.kind === ChatEventKind.TIMEOUT) row(ChatRole.ASSISTANT, streamed.text, streamed.id);
    else if (streamed && payload.kind !== ChatEventKind.ANSWER) row(ChatRole.ASSISTANT, '', streamed.id, { remove: true });
    if (payload.kind === ChatEventKind.NEEDS_INPUT) {
      setPending(payload.session_id, payload.question, payload.more ? `${text} ${t(MascotText.ASK_MORE)}` : text, null, payload);
      return onAlert({ kind: NotifyKind.NEEDS_YOU, text });
    }
    if (payload.kind === ChatEventKind.ANSWER || payload.kind === ChatEventKind.TIMEOUT) {
      const final = payload.more ? `${text} ${t(MascotText.ASK_MORE)}` : text;
      answerLine(ChatRole.ASSISTANT, final, payload.kind === ChatEventKind.ANSWER ? answerRow : undefined, payload, { peek: true });
      // Hết giờ chờ = việc còn chạy (BE báo chủ động khi xong) — chưa phải "xong".
      return payload.kind === ChatEventKind.ANSWER ? onAlert({ kind: NotifyKind.DONE, text }) : undefined;
    }
    row(ChatRole.ERROR, errorText(text));
  }

  /** Câu chốt của lượt đã thôi chờ: hiện như báo chủ động (dòng mới, không đụng lượt đang chạy); tiến trình / chữ chạy thì bỏ. */
  function lateEvent(payload) {
    const text = answerText(typeof payload.text === 'string' ? payload.text : '', payload);
    received(payload.notice_id);
    if (payload.kind === ChatEventKind.NEEDS_INPUT) {
      stale = null;
      setPending(payload.session_id, payload.question, payload.more ? `${text} ${t(MascotText.ASK_MORE)}` : text, null, payload);
      return onAlert({ kind: NotifyKind.NEEDS_YOU, text });
    }
    if (payload.kind !== ChatEventKind.ANSWER && payload.kind !== ChatEventKind.TIMEOUT) return;
    stale = null;
    answerLine(ChatRole.ASSISTANT, payload.more ? `${text} ${t(MascotText.ASK_MORE)}` : text, undefined, payload);
    if (payload.kind === ChatEventKind.ANSWER) onAlert({ kind: NotifyKind.DONE, text });
  }

  /**
   * Đã nhận báo `id` (từ `notify`, `inbox`, hay `notice_id` của câu chốt): xác nhận để BE bỏ khỏi hộp báo của máy (BE giữ tới khi máy
   * nhận — máy offline / rớt mạng lúc gửi thì nối lại vẫn có). Trả `false` khi đã nhận rồi (bỏ trùng: câu chốt tới cả bằng chat_event lẫn
   * hộp báo khi nối lại).
   */
  function received(id) {
    if (typeof id !== 'string' || !id) return true;
    if (features.inbox) emitQuiet(DeviceEvent.NOTIFY_ACK, { ids: [id] });
    if (seenNotify.has(id)) return false;
    seenNotify.add(id);
    if (seenNotify.size > SEEN_NOTIFY_MAX) seenNotify.delete(seenNotify.values().next().value);
    return true;
  }
  const emitQuiet = (event, payload) => {
    const s = socket();
    if (s?.connected) try { s.emit(event, payload); } catch { /* đã rớt */ }
  };

  /** Ack của HELLO: BE có gì thì dùng nấy (BE cũ không có hộp báo / nút dừng). */
  function setServerFeatures(list) {
    const has = (f) => Array.isArray(list) && list.includes(f);
    voiceSupported = has(ServerFeature.VOICE);
    features.inbox = notices && has(ServerFeature.INBOX);
    features.cancel = has(ServerFeature.CHAT_CANCEL);
    features.newChat = has(ServerFeature.CHAT_NEW);
    features.parallel = has(ServerFeature.CHAT_PARALLEL);
  }

  /**
   * Nút "Chat mới" trên bảng của linh vật: BE mở phiên mới cho máy (câu kế đi vào đó, phiên cũ vẫn trên Aivin) → xoá hội thoại trong ô
   * hỏi. Câu hỏi đang chờ (của việc khác) vẫn giữ và hiện lại. Đang chờ lượt / đang nói chuyện thì không đổi giữa chừng.
   */
  async function newChat() {
    if (refuseBusy()) return;
    const s = socket();
    if (!s?.connected) return send({ t: AskCommand.STATUS, text: t(MascotText.ASK_OFFLINE) });
    if (!features.newChat) return send({ t: AskCommand.STATUS, text: t(MascotText.ASK_ERR_UNSUPPORTED) });
    let ack;
    try {
      ack = await s.timeout(ACK_TIMEOUT_MS).emitWithAck(DeviceEvent.CHAT_NEW, surfaceField());
    } catch (e) {
      return send({ t: AskCommand.STATUS, text: failedSend(e) });
    }
    if (!ack?.ok) return send({ t: AskCommand.STATUS, text: errorText(ack?.error) });
    streaming = null;
    stale = null;
    target = null;
    currentSessionId = null;
    files.splice(0);
    syncFiles();
    chatEpoch++;
    send({ t: AskCommand.CLEAR });
    if (queue.length) showHead();
    send({ t: AskCommand.STATUS, text: t(MascotText.ASK_NEW_CHAT_DONE) });
  }

  /**
   * Vừa nối (sau HELLO): lấy báo chưa nhận trong lúc offline — hiện như báo chủ động (đã nhận thì bỏ trùng) — rồi kiểm câu hỏi đang ghim
   * còn chờ không.
   */
  async function syncInbox() {
    const s = socket();
    if (!features.inbox || !s?.connected) return;
    let ack;
    try {
      ack = await s.timeout(ACK_TIMEOUT_MS).emitWithAck(DeviceEvent.INBOX, {});
    } catch {
      return;
    }
    for (const notice of Array.isArray(ack?.notices) ? ack.notices : []) onNotify(notice);
    await checkQuestions();
  }

  /** Câu hỏi đang ghim đã đóng ở nơi khác (trả lời trên web / máy khác, hết hạn) → bỏ nút, báo một dòng. Đang gửi câu trả lời thì thôi. */
  async function checkQuestions() {
    const s = socket();
    // Câu hỏi không gắn phiên (việc chờ duyệt của kênh canh, `watch-draft:<id>`): BE hỏi nguồn của nó — BE cũ chỉ đọc mục có phiên.
    const items = queue.map((q) => ({ ...(q.session_id ? { session_id: q.session_id } : {}), reply_id: q.reply_id }));
    if (!features.inbox || !s?.connected || !items.length || current) return;
    let ack;
    try {
      ack = await s.timeout(ACK_TIMEOUT_MS).emitWithAck(DeviceEvent.QUESTIONS, { items });
    } catch {
      return;
    }
    // Trong lúc chờ ack chủ máy đã gửi câu trả lời → câu hỏi đóng là do chính máy này.
    if (current || !Array.isArray(ack?.closed)) return;
    for (const id of ack.closed) {
      if (!queue.some((q) => q.reply_id === id)) continue;
      resolve(id);
      row(ChatRole.ASSISTANT, t(MascotText.ASK_ANSWERED_ELSEWHERE));
    }
  }
  /** Câu hỏi máy này đang gửi câu trả lời (chờ ack) — BE báo đóng câu đó là do chính máy này, lượt tự bỏ nút. */
  let answering = null;
  /**
   * BE báo câu hỏi đã xử lý ở nơi khác (`device:question_closed`: duyệt trên web / máy khác) → bỏ nút ngay, không chờ lần kiểm định kỳ.
   */
  function onQuestionClosed(payload) {
    const ids = Array.isArray(payload?.reply_ids) ? payload.reply_ids.filter((x) => typeof x === 'string') : [];
    for (const id of ids) {
      if (id === answering || !queue.some((q) => q.reply_id === id)) continue;
      resolve(id);
      row(ChatRole.ASSISTANT, t(MascotText.ASK_ANSWERED_ELSEWHERE));
    }
  }
  let questionTimer = null;
  const watchQuestions = () => {
    if (questionTimer || !queue.length) return;
    questionTimer = timers.setTimeout(() => {
      questionTimer = null;
      void checkQuestions().finally(watchQuestions);
    }, QUESTION_CHECK_MS);
    questionTimer?.unref?.();
  };

  /** Bấm "Mở công cụ": xin HTML từ BE, mở cửa sổ riêng trong sandbox. Không được thì mở phiên trên web. */
  async function openTool({ session_id: sessionId, message_id: messageId, index, title } = {}) {
    if (typeof sessionId !== 'string' || typeof messageId !== 'string') return;
    const fail = () => {
      send({ t: AskCommand.STATUS, text: t(MascotText.ASK_WEBVIEW_FAILED) });
    };
    const s = socket();
    if (!s?.connected) return fail();
    try {
      const ack = await s.timeout(ACK_TIMEOUT_MS).emitWithAck(DeviceEvent.WEBVIEW, { session_id: sessionId, message_id: messageId, index: Number(index) || 0 });
      if (!ack?.ok || typeof ack.html !== 'string' || !openToolWindow(ack.html, String(title || t(MascotText.ASK_WEBVIEW_TITLE)))) fail();
    } catch {
      fail();
    }
  }

  /** Nút dừng trong ô hỏi: dừng lượt đang chạy (BE huỷ như nút dừng trên web, rồi báo `error` mã `cancelled`). */
  async function cancel() {
    const s = socket();
    if (!current || !features.cancel || !s?.connected) return;
    try {
      await s.timeout(ACK_TIMEOUT_MS).emitWithAck(DeviceEvent.CHAT_CANCEL, { request_id: current, ...surfaceField() });
    } catch { /* lượt vẫn kết thúc bằng sự kiện của BE, hoặc hết giờ im lặng */ }
  }

  /**
   * Báo chủ động (`device:notify`): việc của chủ máy xong / lỗi / cần trả lời — hiện một dòng trong ô hỏi + bong bóng; có câu hỏi thì
   * thành câu hỏi đang chờ (nút / gõ để trả lời). Máy nối lại có thể nhận lại cùng `id` → bỏ trùng.
   */
  function onNotify(payload) {
    // Khách trên kênh nhúng cần nhân viên: không phải việc AI giao chủ máy → chỉ mức 2 (Max) hiện, tiêu đề tự nói đủ nên không gắn nhãn.
    const isCustomer = payload?.kind === NotifyKind.CUSTOMER;
    if (!payload || typeof payload.kind !== 'string' || (!isCustomer && !NOTIFY_LABEL[payload.kind])) return;

    // "Cần bạn" luôn qua mọi mức, kể cả báo không kèm câu hỏi có cấu trúc.
    const isHil = payload.kind === NotifyKind.NEEDS_YOU;
    const isCurrentSession = !!(currentSessionId && payload.session_id === currentSessionId);

    // Lọc theo tần suất thông báo:
    // 0 = Min: chỉ session hiện tại của linh vật HOẶC câu hỏi HIL cần xử lý.
    // 1 = Mid: session hiện tại, việc trên máy, HOẶC câu hỏi HIL cần xử lý.
    // 2 = Max: mọi thông báo trên hệ thống.
    // "Việc trên máy" = phiên chat mở từ máy này (deviceSessions) hoặc câu trả lời theo dõi tiếp của lượt chat từ máy (id `chat:<tin>`,
    // DeviceChatService.noticeOf) — chưa có phiên hiện tại thì báo khác (job, phiên web…) vẫn bị lọc, không lọt hết như trước 02/11/2026.
    if (currentNotifyFreq === 0) {
      if (!isCurrentSession && !isHil) return;
    } else if (currentNotifyFreq === 1) {
      // Việc hỏng cũng là "cần xử lý" ở mức này (Min chỉ giữ câu hỏi chờ trả lời).
      const onDevice = deviceSessions.has(payload.session_id) || (typeof payload.id === 'string' && payload.id.startsWith('chat:'));
      if (!isCurrentSession && !isHil && !onDevice && payload.kind !== NotifyKind.FAILED) return;
    }
    // Sau bộ lọc: `received` xác nhận với BE (BE xoá khỏi hộp báo) — báo bị lọc còn trong hộp, nâng mức thì lần nối sau vẫn nhận được.
    if (payload.id && !received(payload.id)) return;

    const label = isCustomer ? '' : t(NOTIFY_LABEL[payload.kind]);
    const title = typeof payload.title === 'string' ? payload.title.trim() : '';
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    const line = [isCustomer ? title : `${label}${title ? `: ${title}` : ''}`, text].filter(Boolean).join('\n');
    const url = safeWebUrl(payload.url) || (payload.session_id ? safeWebUrl(webUrlForSession(payload.session_id, serverUrl)) : null);
    if (payload.kind === NotifyKind.NEEDS_YOU && payload.question) setPending(payload.session_id, payload.question, line, url, payload);
    else {
      // Báo có nguyên văn: giữ dòng đầu (nhãn + tên việc), thay phần chữ rút gọn.
      const head = [isCustomer ? title : `${label}${title ? `: ${title}` : ''}`, payload.full].filter(Boolean).join('\n\n');
      answerLine(payload.kind === NotifyKind.FAILED ? ChatRole.ERROR : ChatRole.ASSISTANT, line, undefined, payload.full ? { ...payload, full: head } : payload, url ? { url } : {});
    }
    onAlert({ kind: payload.kind, text: isCustomer ? title || text : `${label}: ${text || title}`, ...(url ? { url } : {}) });
  }

  // ---- Nói chuyện realtime ----
  /** null = không nói chuyện; còn lại: đã `ready` chưa, dòng chat của người / của bot đang dựng, bot có đang phát tiếng. */
  let call = null;
  let voiceSupported = true;

  const voiceState = (state) => send({ t: VoiceCommand.STATE, state });
  const emitVoice = (event) => { try { socket()?.emit(event); } catch { /* đã rớt */ } };
  /** Hẹn giờ của phiên nói chuyện không giữ tiến trình sống (daemon đã có socket giữ). */
  const later = (fn, ms) => { const h = timers.setTimeout(fn, ms); h?.unref?.(); return h; };
  const clearCallTimers = (c) => {
    timers.clearTimeout(c.readyTimer);
    timers.clearTimeout(c.idleTimer);
  };
  const dropProgress = () => row(ChatRole.PROGRESS, '', PROGRESS_ROW, { remove: true });
  const endCall = (text = '') => {
    if (!call) return;
    clearCallTimers(call);
    if (!call.record) dropProgress();
    call = null;
    send({ t: VoiceCommand.END, text });
  };
  /** Có ai đó nói / bot đang trả lời → tính lại giờ im lặng. */
  const touch = () => { if (call) call.lastActivity = now(); };
  const checkIdle = (me) => {
    if (call !== me) return;
    if (me.speaking) touch();
    const limit = me.awaiting ? VOICE_AWAIT_MS : VOICE_IDLE_MS;
    if (now() - me.lastActivity >= limit) {
      emitVoice(DeviceEvent.VOICE_STOP);
      return endCall(t(MascotText.VOICE_IDLE_ENDED));
    }
    me.idleTimer = later(() => checkIdle(me), VOICE_IDLE_CHECK_MS);
  };
  /** Chữ lỗi BE gửi: mã quen (DeviceChatError) → câu của máy; còn lại BE đã viết sẵn theo ngôn ngữ người dùng. */
  const voiceErrorText = (message) => (!message || ERROR_TEXT[message] || message === 'failed' ? errorText(message) : String(message));
  const finishBotRow = () => {
    call.botRow = null;
    call.botText = '';
  };

  /** BE báo trong ack của `device:hello` có `voice` hay không — BE cũ thì bấm mic báo cần bản mới ngay. */
  function setVoiceSupported(on) {
    voiceSupported = !!on;
  }

  async function voiceStart(window = null) {
    if (call) return;
    const s = socket();
    if (!s?.connected) return send({ t: VoiceCommand.END, text: t(MascotText.ASK_OFFLINE) });
    if (current) return send({ t: VoiceCommand.END, text: t(MascotText.ASK_ERR_BUSY) });
    if (micBusy()) return send({ t: VoiceCommand.END, text: t(MascotText.VOICE_MIC_BUSY) });
    if (!voiceSupported) {
      call = { record: true, ready: true, chunks: [], bytes: 0 };
      return send({ t: VoiceCommand.BEGIN, in_rate: RECORD_RATE, out_rate: VOICE_OUT_RATE, state: VoiceState.RECORDING });
    }
    target = window;
    const me = { ready: false, userRow: null, botRow: null, botText: '', speaking: false, awaiting: false, turn: 0, lastActivity: now() };
    call = me;
    me.readyTimer = later(() => {
      if (call !== me || me.ready) return;
      emitVoice(DeviceEvent.VOICE_STOP);
      endCall(t(MascotText.ASK_ERR_FAILED));
    }, VOICE_READY_TIMEOUT_MS);
    let ack;
    try {
      // Xin âm thanh ADPCM nhị phân (~5 lần nhỏ hơn PCM base64); BE cũ không trả `codec` → PCM base64 như trước.
      ack = await s.timeout(ACK_TIMEOUT_MS).emitWithAck(DeviceEvent.VOICE_START, { ...context(), codec: VOICE_CODEC });
    } catch (e) {
      if (call === me) endCall(failedSend(e));
      return;
    }
    // Đã bấm kết thúc trong lúc chờ ack → đóng phiên BE vừa mở.
    if (call !== me) return ack?.ok ? emitVoice(DeviceEvent.VOICE_STOP) : undefined;
    if (!ack?.ok) return endCall(errorText(ack?.error));
    if (ack.codec === VOICE_CODEC) me.encode = createAdpcmEncoder();
  }

  /** Đoạn mic từ cửa sổ → BE (bỏ khi chưa `ready` / đã rớt mạng). */
  function voiceAudio(audio) {
    const s = socket();
    if (!call?.ready || typeof audio !== 'string' || !audio) return;
    if (call.record) {
      const pcm = Buffer.from(audio, 'base64');
      call.chunks.push(pcm);
      call.bytes += pcm.length;
      if (call.bytes >= MAX_RECORD_BYTES) void finishRecording(true);
      return;
    }
    if (!s?.connected) return;
    s.emit(DeviceEvent.VOICE_AUDIO, { audio: call.encode ? call.encode(Buffer.from(audio, 'base64')) : audio });
  }

  /**
   * Bấm mic khi bot đang nói: cửa sổ đã tự bỏ phần chưa phát; BE huỷ lượt trả lời. Chỉ gửi khi bot thật sự đang nói — gửi lúc bot im thì
   * nhà cung cấp báo lỗi và đóng phiên (đo thật trên web 25/09/2026).
   */
  function voiceInterrupt() {
    if (!call?.speaking) return;
    call.speaking = false;
    finishBotRow();
    emitVoice(DeviceEvent.VOICE_INTERRUPT);
    voiceState(VoiceState.LISTENING);
  }

  /** Cửa sổ kết thúc (bấm mic / đóng ô / cửa sổ chết): đóng phiên BE, cửa sổ đã tự dừng. */
  function voiceStop() {
    if (!call) return;
    if (call.record) return void finishRecording(false);
    clearCallTimers(call);
    dropProgress();
    call = null;
    emitVoice(DeviceEvent.VOICE_STOP);
  }

  /** Cửa sổ mất mic (rút ra / Bluetooth rớt, mở lại không được) → kết thúc, báo kiểm tra micro. */
  function voiceMicLost() {
    if (!call) return;
    if (!call.record) emitVoice(DeviceEvent.VOICE_STOP);
    endCall(t(MascotText.ASK_NO_MIC));
  }

  /** Mất kết nối máy chủ: phiên thoại trên BE đã đóng theo socket. */
  function voiceDisconnected() {
    endCall(t(MascotText.ASK_OFFLINE));
  }

  /** Chế độ ghi: nói xong (bấm mic, hoặc chạm giới hạn → tự dừng cửa sổ) → chữ → hỏi như câu gõ. */
  async function finishRecording(auto) {
    const rec = call;
    call = null;
    const status = (text) => send({ t: AskCommand.STATUS, text });
    const transcribing = t(MascotText.ASK_TRANSCRIBING);
    if (auto) send({ t: VoiceCommand.END, text: transcribing });
    else status(transcribing);
    if (rec.bytes < MIN_RECORD_BYTES) return status(t(MascotText.ASK_TOO_SHORT));
    const s = socket();
    if (!s?.connected) return status(t(MascotText.ASK_OFFLINE));
    let res;
    try {
      res = await s.timeout(STT_TIMEOUT_MS).emitWithAck(DeviceEvent.STT, { audio: pcmToWav(Buffer.concat(rec.chunks)), lang: currentLang });
    } catch (e) {
      return status(failedSend(e));
    }
    if (!res?.ok || !res.text) return status(errorText(res?.error));
    status('');
    return ask(res.text, target);
  }

  function onVoiceEvent(payload) {
    if (!call || call.record || !payload || typeof payload.kind !== 'string') return;
    const text = typeof payload.text === 'string' ? payload.text : '';
    if (payload.kind !== VoiceEventKind.ERROR && payload.kind !== VoiceEventKind.CLOSED) touch();
    switch (payload.kind) {
      case VoiceEventKind.READY:
        if (call.ready) return;
        call.ready = true;
        timers.clearTimeout(call.readyTimer);
        { const me = call; me.idleTimer = later(() => checkIdle(me), VOICE_IDLE_CHECK_MS); }
        send({ t: VoiceCommand.BEGIN, in_rate: Number(payload.input_sample_rate) || VOICE_IN_RATE, out_rate: Number(payload.output_sample_rate) || VOICE_OUT_RATE });
        return;
      case VoiceEventKind.USER_TRANSCRIPT:
        // Chữ cả câu đến giờ (không phải phần thêm) — cùng một dòng tới khi chốt.
        if (!text) return;
        call.userRow ||= `voice-user-${++call.turn}`;
        row(ChatRole.USER, text, call.userRow, payload.final ? {} : { partial: true });
        if (payload.final) {
          call.userRow = null;
          call.awaiting = true;
          voiceState(VoiceState.THINKING);
        }
        return;
      case VoiceEventKind.ASSISTANT_TRANSCRIPT:
        // final=false là phần thêm, final=true là cả câu.
        call.botText = payload.final ? text : call.botText + text;
        if (!call.botText) return;
        call.botRow ||= `voice-bot-${++call.turn}`;
        call.awaiting = false;
        dropProgress();
        row(ChatRole.ASSISTANT, call.botText, call.botRow);
        return;
      case VoiceEventKind.AUDIO:
        {
          // Cửa sổ nhận PCM base64 (stdin là chữ): tiếng ADPCM nhị phân giải ở đây.
          const audio = payload.codec === VOICE_CODEC ? decodeAdpcm(payload.audio).toString('base64') : payload.audio;
          if (typeof audio !== 'string' || !audio) return;
          send({ t: VoiceCommand.PLAY, audio });
        }
        call.awaiting = false;
        if (!call.speaking) {
          call.speaking = true;
          voiceState(VoiceState.SPEAKING);
        }
        return;
      case VoiceEventKind.AUDIO_DONE:
        call.speaking = false;
        finishBotRow();
        voiceState(VoiceState.LISTENING);
        return;
      case VoiceEventKind.SPEECH_STARTED:
        // Người dùng nói chen: bỏ phần tiếng bot chưa phát (BE tự huỷ lượt trả lời).
        send({ t: VoiceCommand.FLUSH });
        call.speaking = false;
        finishBotRow();
        voiceState(VoiceState.LISTENING);
        return;
      case VoiceEventKind.PROGRESS:
        // Agent đang làm việc được giao (run_agent_task): một dòng tiến trình, mất khi bot nói tiếp.
        if (text) row(ChatRole.PROGRESS, text, PROGRESS_ROW);
        return;
      case VoiceEventKind.ERROR:
        emitVoice(DeviceEvent.VOICE_STOP);
        endCall(voiceErrorText(payload.message));
        return;
      case VoiceEventKind.CLOSED:
        endCall(TIMED_OUT_REASONS.has(payload.reason) ? t(MascotText.VOICE_TIMED_OUT) : '');
        return;
      default:
    }
  }

  /** Cửa sổ bấm nút mở trên máy: tra mã → đường dẫn đã đăng ký, kiểm lại (có thể đã bị xoá) rồi mới mở. */
  const openLocal = (id) => {
    const p = localLinks.pathOf(id);
    if (!p || !openLocalPath(p)) send({ t: AskCommand.STATUS, text: t(MascotText.ASK_LOCAL_OPEN_FAILED) });
  };

  return {
    openTool, openLocal,
    ask, reply, replyAt, choose, attach, detach, setWorkDir, workDirDenied, workDir: () => workDir, cancel, newChat, onChatEvent, onNotify, onQuestionClosed, syncInbox, checkQuestions, setServerFeatures, busy: () => !!current || !!call, hasPending: () => queue.length > 0, userWindow: () => target,
    voiceStart, voiceAudio, voiceInterrupt, voiceStop, voiceMicLost, voiceDisconnected, onVoiceEvent, setVoiceSupported, inCall: () => !!call,
    setNotifyFreq: (val) => { const v = Number(val); if (Number.isInteger(v) && v >= 0 && v <= 2) currentNotifyFreq = v; },
    setLang: (l) => { if (l) currentLang = l; },
    getLang: () => currentLang,
    getNotifyFreq: () => currentNotifyFreq,
    getCurrentSessionId: () => currentSessionId,
  };
}
