import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { fetchWebUrl } from './context.mjs';
import { defaultWebUrl } from './servers.mjs';
import { missionAuthHeaders, missionServerUrl, resolveWorkspace } from './workspace.mjs';
import { driveOpenUrl, OpenFileError, OpenFileFailure } from './openFile.mjs';

const DEFAULT_WEB_URL = 'https://app.aivin.cloud';
const MAX_MATERIAL_FILES = 12;
const MAX_MATERIAL_CHARS = 40_000;
const MAX_GROUNDING_CHARS = 40_000;
const ALLOWED_EXTS = new Set(['docx', 'xlsx', 'pptx', 'md']);

async function resolveWebUrl(serverUrl) {
  return process.env.AIVIN_WEB_URL || (await fetchWebUrl(serverUrl)) || defaultWebUrl(serverUrl) || DEFAULT_WEB_URL;
}

const BINARY_PROBE_BYTES = 4096;

/** Tệp nhị phân (pdf/docx/ảnh…) có byte NUL ở đầu — đọc UTF-8 sẽ ra rác và làm hỏng nguyên liệu, nên phải từ chối rõ ràng. */
function looksBinary(buffer) {
  return buffer.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

function readUtf8Bounded(filePath, maxChars) {
  const abs = path.resolve(filePath);
  const buffer = fs.readFileSync(abs);
  if (looksBinary(buffer)) {
    throw new Error(
      `Material "${path.basename(abs)}" is a binary file (pdf/docx/image…). Handoff materials must be UTF-8 text: extract its text first (or use --grounding-file), `
      + 'or upload the file to AIVIN Drive and reference it in the prompt.',
    );
  }
  return buffer.toString('utf8').slice(0, maxChars).trim();
}

function collectHandoffMaterials({ grounding, groundingFile, materialFiles = [] } = {}) {
  let groundingText = typeof grounding === 'string' ? grounding.trim() : '';
  if (!groundingText && groundingFile) {
    groundingText = readUtf8Bounded(groundingFile, MAX_GROUNDING_CHARS);
  }
  if (groundingText) {
    groundingText = groundingText.slice(0, MAX_GROUNDING_CHARS);
  }

  const files = (Array.isArray(materialFiles) ? materialFiles : [])
    .filter((f) => typeof f === 'string' && f.trim())
    .slice(0, MAX_MATERIAL_FILES);

  const materials = [];
  for (const file of files) {
    const content = readUtf8Bounded(file, MAX_MATERIAL_CHARS);
    if (!content) continue;
    materials.push({ name: path.basename(file), content });
  }

  return { groundingText, materials };
}

async function resolveHandoffTarget({ workspace, serverUrl: customServerUrl, auth: customAuth } = {}) {
  if (!customAuth && !process.env.API_KEY) throw new OpenFileFailure(OpenFileError.NOT_LOGGED_IN);
  const serverUrl = customServerUrl || missionServerUrl();
  const auth = customAuth || missionAuthHeaders();
  const ws = workspace && customServerUrl
    ? { id: workspace }
    : await resolveWorkspace(serverUrl, auth, workspace);
  const workspaceId = String(ws.id || ws._id);
  return { serverUrl, auth, workspaceId };
}

/**
 * Bàn giao ngược việc soạn tài liệu nghiệp vụ (docx / xlsx / pptx / md) từ công cụ ngoài (vd LightCode)
 * lên bộ máy soạn thảo AI của AIVIN kèm gói nguyên liệu sự thật.
 * Trả ngay link AIVIN Drive trong lúc AIVIN tiếp tục soạn ở nền.
 */
export async function handoffCreateDoc({
  prompt,
  name,
  extension = 'docx',
  workspace,
  folder,
  grounding,
  groundingFile,
  materialFiles = [],
  lang,
  interactive = false,
  serverUrl: customServerUrl,
  auth: customAuth,
  webUrl: customWebUrl,
} = {}) {
  if (!customAuth && !process.env.API_KEY) throw new OpenFileFailure(OpenFileError.NOT_LOGGED_IN);
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('Prompt is required to create a document on AIVIN.');

  const ext = ALLOWED_EXTS.has(String(extension || '').toLowerCase())
    ? String(extension).toLowerCase()
    : 'docx';

  const { serverUrl, auth, workspaceId } = await resolveHandoffTarget({
    workspace,
    serverUrl: customServerUrl,
    auth: customAuth,
  });

  const { groundingText, materials } = collectHandoffMaterials({ grounding, groundingFile, materialFiles });

  const payload = {
    prompt: cleanPrompt,
    extension: ext,
    ...(name ? { name: String(name).trim().slice(0, 200) } : {}),
    ...(folder ? { folder_id: String(folder).trim() } : {}),
    ...(groundingText ? { grounding: groundingText } : {}),
    ...(materials.length ? { materials } : {}),
    ...(lang ? { lang: String(lang).trim() } : {}),
    ...(interactive ? { interactive: true } : {}),
  };

  let res;
  try {
    res = await axios.post(
      `${serverUrl}/fileshare/${encodeURIComponent(workspaceId)}/handoff-create`,
      payload,
      { ...auth, timeout: 60_000 },
    );
  } catch (e) {
    const reason = e?.response?.data?.message || e?.message || e?.code || 'unknown error';
    throw new Error(`AIVIN document handoff failed: ${reason}`, { cause: e });
  }

  const data = res.data ?? {};
  const fileId = String(data.file_id || data.id || '');
  if (!fileId) throw new Error('AIVIN did not return a file_id for the created document.');

  const webUrl = customWebUrl || (await resolveWebUrl(serverUrl));
  const url = driveOpenUrl(webUrl, { fileId, workspaceId });
  return {
    url,
    fileId,
    workspaceId,
    ...(data.folder_id ? { folderId: String(data.folder_id) } : folder ? { folderId: String(folder) } : {}),
    name: String(data.name || name || ''),
    extension: String(data.extension || ext),
    status: String(data.status || 'generating'),
    ...(data.job_status ? { jobStatus: String(data.job_status) } : {}),
  };
}

/**
 * Bàn giao yêu cầu chỉnh sửa / thiết kế lại một tài liệu ĐÃ CÓ trên AIVIN Drive từ công cụ ngoài
 * (vd LightCode) sang bộ máy AI tài liệu của AIVIN kèm gói nguyên liệu sự thật.
 * Trả ngay link AIVIN Drive trong lúc AIVIN tiếp tục chỉnh sửa ở nền.
 */
export async function handoffEditDoc({
  fileId,
  prompt,
  workspace,
  grounding,
  groundingFile,
  materialFiles = [],
  lang,
  serverUrl: customServerUrl,
  auth: customAuth,
  webUrl: customWebUrl,
} = {}) {
  if (!customAuth && !process.env.API_KEY) throw new OpenFileFailure(OpenFileError.NOT_LOGGED_IN);
  const cleanFileId = String(fileId || '').trim();
  if (!cleanFileId) throw new Error('File ID is required to edit a document on AIVIN.');

  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('Prompt is required to edit a document on AIVIN.');

  const { serverUrl, auth, workspaceId } = await resolveHandoffTarget({
    workspace,
    serverUrl: customServerUrl,
    auth: customAuth,
  });

  const { groundingText, materials } = collectHandoffMaterials({ grounding, groundingFile, materialFiles });

  const payload = {
    file_id: cleanFileId,
    prompt: cleanPrompt,
    ...(groundingText ? { grounding: groundingText } : {}),
    ...(materials.length ? { materials } : {}),
    ...(lang ? { lang: String(lang).trim() } : {}),
  };

  let res;
  try {
    res = await axios.post(
      `${serverUrl}/fileshare/${encodeURIComponent(workspaceId)}/handoff-edit`,
      payload,
      { ...auth, timeout: 60_000 },
    );
  } catch (e) {
    const reason = e?.response?.data?.message || e?.message || e?.code || 'unknown error';
    throw new Error(`AIVIN document edit handoff failed: ${reason}`, { cause: e });
  }

  const data = res.data ?? {};
  const returnedFileId = String(data.file_id || data.id || cleanFileId);
  const webUrl = customWebUrl || (await resolveWebUrl(serverUrl));
  const url = driveOpenUrl(webUrl, { fileId: returnedFileId, workspaceId });
  return {
    url,
    fileId: returnedFileId,
    workspaceId,
    ...(data.folder_id ? { folderId: String(data.folder_id) } : {}),
    name: String(data.name || ''),
    extension: String(data.extension || ''),
    status: String(data.status || 'editing'),
    ...(data.job_status ? { jobStatus: String(data.job_status) } : {}),
  };
}

const JOB_TERMINAL = new Set(['ready', 'failed']);
const JOB_WAITING_ON_USER = 'needs_input';
const DEFAULT_WAIT_TIMEOUT_SEC = 900;
const DEFAULT_POLL_INTERVAL_SEC = 5;
const MIN_POLL_INTERVAL_SEC = 1;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jobUrl(serverUrl, workspaceId, fileId, suffix) {
  return `${serverUrl}/fileshare/${encodeURIComponent(workspaceId)}/handoff/${encodeURIComponent(fileId)}/${suffix}`;
}

function describeError(prefix, e) {
  const reason = e?.response?.data?.message || e?.message || e?.code || 'unknown error';
  return new Error(`${prefix}: ${reason}`, { cause: e });
}

/** Trạng thái Document Job của một tệp đã bàn giao (queued | running | needs_input | ready | failed) kèm câu hỏi/báo cáo chất lượng. */
export async function docJobStatus({ fileId, workspace, serverUrl: customServerUrl, auth: customAuth } = {}) {
  const cleanFileId = String(fileId || '').trim();
  if (!cleanFileId) throw new Error('File ID is required to read a document job.');
  const { serverUrl, auth, workspaceId } = await resolveHandoffTarget({ workspace, serverUrl: customServerUrl, auth: customAuth });
  try {
    const res = await axios.get(jobUrl(serverUrl, workspaceId, cleanFileId, 'status'), { ...auth, timeout: 30_000 });
    return { workspaceId, ...(res.data ?? {}) };
  } catch (e) {
    throw describeError('AIVIN document status failed', e);
  }
}

/**
 * Chờ job đạt trạng thái kết thúc (`ready` | `failed`) HOẶC `needs_input` (cần agent trả lời) — dừng ở cái nào tới trước.
 * Hết `timeoutSec` mà chưa xong thì trả trạng thái hiện tại kèm `timedOut: true` (job vẫn chạy tiếp ở nền).
 */
export async function docJobWait({ fileId, workspace, timeoutSec = DEFAULT_WAIT_TIMEOUT_SEC, intervalSec = DEFAULT_POLL_INTERVAL_SEC, onTick, serverUrl, auth } = {}) {
  const deadline = Date.now() + Math.max(1, Number(timeoutSec) || DEFAULT_WAIT_TIMEOUT_SEC) * 1000;
  const interval = Math.max(MIN_POLL_INTERVAL_SEC, Number(intervalSec) || DEFAULT_POLL_INTERVAL_SEC) * 1000;
  for (;;) {
    const job = await docJobStatus({ fileId, workspace, serverUrl, auth });
    if (typeof onTick === 'function') onTick(job);
    if (JOB_TERMINAL.has(job.status) || job.status === JOB_WAITING_ON_USER) return { ...job, timedOut: false };
    if (Date.now() + interval > deadline) return { ...job, timedOut: true };
    await sleep(interval);
  }
}

/**
 * Trả lời câu hỏi làm rõ của job `needs_input`. `answers` = [{ id, answer }] với id là chỉ số câu hỏi từ 0; bỏ trống = "dùng phương án mặc định".
 */
export async function docJobAnswer({ fileId, workspace, answers = [], note, serverUrl: customServerUrl, auth: customAuth } = {}) {
  const cleanFileId = String(fileId || '').trim();
  if (!cleanFileId) throw new Error('File ID is required to answer a document job.');
  const { serverUrl, auth, workspaceId } = await resolveHandoffTarget({ workspace, serverUrl: customServerUrl, auth: customAuth });
  const payload = {
    ...(answers.length ? { answers: answers.map((a) => ({ id: String(a.id), answer: String(a.answer ?? '') })) } : {}),
    ...(note ? { note: String(note) } : {}),
  };
  try {
    const res = await axios.post(jobUrl(serverUrl, workspaceId, cleanFileId, 'answer'), payload, { ...auth, timeout: 30_000 });
    return { workspaceId, ...(res.data ?? {}) };
  } catch (e) {
    throw describeError('AIVIN document answer failed', e);
  }
}

/** Tải bản xuất của tài liệu (docx | pdf | md | html | xlsx…) về `outPath` (mặc định thư mục hiện tại). */
export async function docJobExport({ fileId, workspace, format = 'docx', outPath, serverUrl: customServerUrl, auth: customAuth } = {}) {
  const cleanFileId = String(fileId || '').trim();
  if (!cleanFileId) throw new Error('File ID is required to export a document.');
  const { serverUrl, auth, workspaceId } = await resolveHandoffTarget({ workspace, serverUrl: customServerUrl, auth: customAuth });
  let res;
  try {
    res = await axios.get(jobUrl(serverUrl, workspaceId, cleanFileId, 'export'), {
      ...auth, params: { format }, responseType: 'arraybuffer', timeout: 120_000,
    });
  } catch (e) {
    throw describeError('AIVIN document export failed', e);
  }
  const disposition = String(res.headers?.['content-disposition'] || '');
  const nameMatch = /filename="?([^";]+)"?/i.exec(disposition);
  const serverName = nameMatch ? decodeURIComponent(nameMatch[1]) : `${cleanFileId}.${format}`;
  let target = path.resolve(outPath || serverName);
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, serverName);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.from(res.data));
  return { path: target, bytes: res.data.byteLength ?? Buffer.byteLength(Buffer.from(res.data)), format, fileId: cleanFileId, workspaceId };
}
