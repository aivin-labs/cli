import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import { createHash } from 'crypto';
import { appSurfaceUrl } from './appSurface.mjs';
import { fetchWebUrl } from './context.mjs';
import { defaultWebUrl } from './servers.mjs';
import { startPreviewServer } from './localPreview.mjs';
import { missionAuthHeaders, missionServerUrl, resolveWorkspace } from './workspace.mjs';
import { spawn } from 'child_process';
import { LoginApp, browserLogin, openBrowser, saveGlobalApiKey, tryFetchWhoami } from './auth.mjs';
import { LOCAL_BROWSERS, detectDefaultBrowserId, resolveBrowserInstall } from './localBrowser.mjs';
import { mascotLang } from './remote/mascot/strings.mjs';

/**
 * `aivin open <tệp>` (04/11/2026) — mở tệp trên máy bằng Drive của Aivin (chưa đăng nhập: trang chỉ-xem, localPreview.mjs). Đã đăng nhập: tải lên workspace cá nhân (hoặc --workspace) rồi mở
 * `<web>/drive?open_file=<id>&workspace_id=<ws>` (deep-link sẵn có của FE, FileShareHook.useOpenFileDeepLink).
 *
 * Drive là bản chính sau khi mở: cùng NỘI DUNG (sha256) đã tải trước đó → mở lại đúng tệp Drive cũ (giữ mọi chỉnh sửa trên Aivin);
 * tệp trên máy đã đổi → tải thành tệp Drive MỚI, không ghi đè bản Drive (có thể đã sửa trên Aivin).
 *
 * Ngoại lệ có chủ đích: `--replace <fileId>` (27/11/2026) — người gọi (vd agent LightCode sửa .docx rồi mở lại) chỉ định rõ tệp Drive cần ghi đè →
 * tải lên với `replace_file_id` (BE giữ cùng file ID, thêm 1 phiên bản). Lỗi thì báo lỗi, KHÔNG tự tạo tệp mới.
 */

export const OPEN_INDEX_FILE = path.join(os.homedir(), '.aivin', 'opened-files.json');
const MAX_INDEX_ENTRIES = 500;
const DEFAULT_WEB_URL = 'https://app.aivin.cloud';

export const OpenDisplay = Object.freeze({ WINDOW: 'window', TAB: 'tab', NONE: 'none' });

export const OpenFileError = Object.freeze({
  NOT_FOUND: 'not_found',
  NOT_A_FILE: 'not_a_file',
  NOT_LOGGED_IN: 'not_logged_in',
  UPLOAD_FAILED: 'upload_failed',
});

/** Chữ hiện cho người dùng (dòng lệnh + thông báo hệ điều hành), theo ngôn ngữ máy (mascotLang). */
const OPEN_TEXT = Object.freeze({
  vi: {
    [OpenFileError.NOT_FOUND]: 'Không tìm thấy tệp: {path}',
    [OpenFileError.NOT_A_FILE]: 'Không phải tệp: {path}',
    [OpenFileError.NOT_LOGGED_IN]: 'Máy này chưa đăng nhập Aivin — mở Terminal và chạy: aivin login',
    [OpenFileError.UPLOAD_FAILED]: 'Tải "{name}" lên Drive không được: {reason}',
    opening: 'Đang mở "{name}" trên Aivin…',
    uploading: 'Đang tải "{name}" lên Drive… ({percent}%)',
    processing: 'Đang xử lý "{name}" và mở tài liệu…',
    failed_title: 'Không mở được bằng AIVIN Bot',
  },
  en: {
    [OpenFileError.NOT_FOUND]: 'File not found: {path}',
    [OpenFileError.NOT_A_FILE]: 'Not a file: {path}',
    [OpenFileError.NOT_LOGGED_IN]: 'This computer is not signed in to Aivin — open a terminal and run: aivin login',
    [OpenFileError.UPLOAD_FAILED]: 'Could not upload "{name}" to Drive: {reason}',
    opening: 'Opening "{name}" in Aivin…',
    uploading: 'Uploading "{name}" to Drive… ({percent}%)',
    processing: 'Processing "{name}" and opening document…',
    failed_title: 'Could not open with AIVIN Bot',
  },
});

export function openText(key, vars = {}, lang = mascotLang()) {
  const table = OPEN_TEXT[lang] || OPEN_TEXT.en;
  return String(table[key] ?? OPEN_TEXT.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
}

export class OpenFileFailure extends Error {
  constructor(code, vars = {}, cause) {
    super(openText(code, vars), cause ? { cause } : undefined);
    this.code = code;
  }
}

export function fileSha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Khoá chỉ mục: cùng máy chủ + workspace (+ thư mục nếu có) + nội dung (đổi nơi lưu không dùng nhầm tệp ở nơi khác). */
export function indexKey({ baseUrl, workspaceId, folderId, sha256 }) {
  return folderId ? `${baseUrl}|${workspaceId}|${folderId}|${sha256}` : `${baseUrl}|${workspaceId}|${sha256}`;
}

export function readOpenIndex(file = OPEN_INDEX_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Ghi chỉ mục, giữ tối đa MAX_INDEX_ENTRIES mục mở gần nhất. */
export function writeOpenIndex(index, file = OPEN_INDEX_FILE) {
  const entries = Object.entries(index)
    .sort((a, b) => String(b[1]?.opened_at || '').localeCompare(String(a[1]?.opened_at || '')))
    .slice(0, MAX_INDEX_ENTRIES);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries), null, 2));
  fs.renameSync(tmp, file);
}

export function driveOpenUrl(webUrl, { fileId, workspaceId }) {
  const params = new URLSearchParams({ open_file: fileId, workspace_id: workspaceId });
  return `${String(webUrl).replace(/\/+$/, '')}/drive?${params.toString()}`;
}

function readLocalFile(filePath) {
  const abs = path.resolve(filePath);
  let stat;
  try { stat = fs.statSync(abs); } catch (e) { throw new OpenFileFailure(OpenFileError.NOT_FOUND, { path: abs }, e); }
  if (!stat.isFile()) throw new OpenFileFailure(OpenFileError.NOT_A_FILE, { path: abs });
  return { abs, name: path.basename(abs), buffer: fs.readFileSync(abs) };
}

/** Tệp Drive đã tải trước đó còn mở được không (bị xoá / mất quyền → tải lại). */
async function driveFileExists(serverUrl, auth, { workspaceId, fileId }) {
  try {
    await axios.get(`${serverUrl}/fileshare/${encodeURIComponent(workspaceId)}/${encodeURIComponent(fileId)}`, { ...auth, timeout: 20_000 });
    return true;
  } catch (e) {
    const status = e?.response?.status;
    if (status === 404 || status === 403 || status === 400) return false;
    throw e;
  }
}

async function uploadToDrive(serverUrl, auth, { workspaceId, folderId, name, buffer, replaceFileId }, onProgress) {
  const form = new FormData();
  form.append('file', new Blob([buffer]), name);
  if (replaceFileId) form.append('replace_file_id', String(replaceFileId));
  else if (folderId) form.append('folder_id', String(folderId));
  try {
    const res = await axios.post(`${serverUrl}/fileshare/${encodeURIComponent(workspaceId)}/upload`, form, {
      ...auth, maxBodyLength: Infinity, maxContentLength: Infinity, timeout: 10 * 60_000,
      onUploadProgress: (e) => {
        if (e.total && onProgress) {
          const percent = Math.min(100, Math.round((e.loaded * 100) / e.total));
          onProgress(percent);
        }
      },
    });
    if (onProgress) onProgress(100, 'processing');
    const id = res.data?.id || res.data?._id;
    if (!id) throw new Error('no file id in the upload response');
    // Ghi đè: giữ nguyên fileId người gọi chỉ định (BE ghi đè cùng ID); nếu BE trả ID khác thì không thể coi là ghi đè.
    if (replaceFileId && String(id) !== String(replaceFileId)) throw new Error(`overwrite returned a different file id (${id})`);
    return String(id);
  } catch (e) {
    const reason = e?.response?.data?.message || e?.message || e?.code || 'unknown error';
    throw new OpenFileFailure(OpenFileError.UPLOAD_FAILED, { name, reason }, e);
  }
}

async function findReusable(serverUrl, auth, { index, key }) {
  const hit = index[key];
  if (!hit?.file_id) return null;
  return (await driveFileExists(serverUrl, auth, { workspaceId: hit.workspace_id, fileId: hit.file_id })) ? hit.file_id : null;
}

/**
 * `--replace`: nội dung máy trùng bản đã tải lên chính tệp `fileId` này (chỉ mục) và tệp còn trên Drive → khỏi tải lại.
 * Tệp không còn (404/403) → trả null để bước ghi đè báo lỗi rõ ràng thay vì lặng lẽ tạo tệp mới.
 */
async function findReplaceUnchanged(serverUrl, auth, { index, baseUrl, workspaceId, sha256, fileId }) {
  const unchanged = Object.entries(index).some(([k, v]) => k.startsWith(`${baseUrl}|${workspaceId}|`) && k.endsWith(`|${sha256}`) && String(v?.file_id) === fileId);
  if (!unchanged) return null;
  return (await driveFileExists(serverUrl, auth, { workspaceId, fileId })) ? fileId : null;
}

/** Sau khi ghi đè, mọi mục chỉ mục cũ trỏ tới tệp này đều ứng với nội dung đã bị thay → bỏ, để mở lại nội dung cũ không nhầm sang bản mới. */
function dropIndexEntriesOfFile(index, { baseUrl, workspaceId, fileId }) {
  for (const [k, v] of Object.entries(index)) {
    if (k.startsWith(`${baseUrl}|${workspaceId}|`) && String(v?.file_id) === fileId) delete index[k];
  }
}

/**
 * Cửa sổ ứng dụng (`--app=`): không thanh địa chỉ / tab, biểu tượng riêng trên taskbar. Chỉ dùng trình duyệt MẶC ĐỊNH và chỉ khi nó là Chromium —
 * phiên đăng nhập Aivin nằm ở đó; trình duyệt khác sẽ bắt đăng nhập lại, nên Firefox / chưa rõ thì trả null (mở tab thường).
 */
export function appWindowCommand(url, { defaultId = detectDefaultBrowserId(), resolve = resolveBrowserInstall } = {}) {
  const browser = LOCAL_BROWSERS.find((b) => b.id === defaultId);
  const install = browser ? resolve(browser) : null;
  return install ? { exe: install.exe, args: ['--start-maximized', `--app=${url}`] } : null;
}

/**
 * Windows: `--start-maximized` chỉ có hiệu lực khi trình duyệt KHỞI ĐỘNG. Edge/Chrome đang chạy (Edge còn chạy nền sẵn nhờ startup boost) thì
 * tiến trình mới chỉ chuyển lệnh cho tiến trình cũ → cờ bị bỏ qua, cửa sổ app mở cỡ mặc định. Nên PowerShell mở trình duyệt rồi tự phóng to
 * cửa sổ mới lên trước (cùng cách khay LaunchPlatformApp). Đường dẫn + tham số qua biến môi trường, không phải lo thoát ký tự.
 */
const WINDOWS_MAXIMIZE_SCRIPT = [
  "$sig = '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr h, int c); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);'",
  '$w = Add-Type -MemberDefinition $sig -Name AivinOpenWindow -Namespace Aivin -PassThru',
  '$before = $w::GetForegroundWindow()',
  '$name = [IO.Path]::GetFileNameWithoutExtension($env:AIVIN_OPEN_EXE)',
  '[void][Diagnostics.Process]::Start($env:AIVIN_OPEN_EXE, $env:AIVIN_OPEN_ARGS)',
  'for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 100; $h = $w::GetForegroundWindow(); if ($h -ne [IntPtr]::Zero -and $h -ne $before) { $p = [uint32]0; [void]$w::GetWindowThreadProcessId($h, [ref]$p); try { if ((Get-Process -Id $p).ProcessName -eq $name) { [void]$w::ShowWindowAsync($h, 3); break } } catch { } } }',
].join('; ');

function spawnDirect(cmd, url) {
  const child = spawn(cmd.exe, cmd.args, { detached: true, stdio: 'ignore' });
  child.on('error', () => openBrowser(url));
  child.unref();
}

async function openInWindow(url, serverUrl) {
  const cmd = appWindowCommand(url);
  if (!cmd) return openBrowser(url);
  if (serverUrl) cmd.args[1] = `--app=${await appSurfaceUrl(url, serverUrl)}`;
  if (process.platform !== 'win32') return spawnDirect(cmd, url);
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_MAXIMIZE_SCRIPT], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, AIVIN_OPEN_EXE: cmd.exe, AIVIN_OPEN_ARGS: cmd.args.map((a) => `"${a}"`).join(' ') },
  });
  child.on('error', () => spawnDirect(cmd, url));
  child.unref();
}

async function showUrl(url, mode, serverUrl) {
  if (mode === OpenDisplay.WINDOW) await openInWindow(url, serverUrl);
  else if (mode === OpenDisplay.TAB) openBrowser(url);
}

async function resolveWebUrl(serverUrl) {
  return process.env.AIVIN_WEB_URL || (await fetchWebUrl(serverUrl)) || defaultWebUrl(serverUrl) || DEFAULT_WEB_URL;
}

/**
 * Hỏi AIVIN gợi ý 3–5 đích lưu phù hợp nhất trên Drive cho một tệp (không lộ cây thư mục ra ngoài).
 * Trả `{ suggestions: [{ label, workspaceId, workspaceName, folderId?, folderPath?, reason }] }`.
 */
export async function suggestDestinations(filePath, { topic, projectName, workspace, limit, serverUrl: customServerUrl, auth: customAuth } = {}) {
  if (!customAuth && !process.env.API_KEY) throw new OpenFileFailure(OpenFileError.NOT_LOGGED_IN);
  const serverUrl = customServerUrl || missionServerUrl();
  const auth = customAuth || missionAuthHeaders();
  // Metadata may contain Windows paths even when this process runs on Linux/macOS.
  const fileName = filePath ? path.win32.basename(String(filePath)) : 'document';
  const ext = path.extname(fileName).replace(/^\./, '').toLowerCase() || undefined;
  let workspaceId;
  if (workspace) {
    const ws = await resolveWorkspace(serverUrl, auth, workspace);
    workspaceId = String(ws.id || ws._id);
  }
  const payload = {
    file_name: fileName,
    ...(ext ? { extension: ext } : {}),
    ...(topic ? { topic: String(topic).slice(0, 500) } : {}),
    ...(projectName ? { project_name: String(projectName).slice(0, 150) } : {}),
    ...(workspaceId ? { workspace_id: workspaceId } : {}),
    ...(Number.isInteger(limit) && limit >= 1 ? { limit: Math.min(limit, 8) } : {}),
  };
  const res = await axios.post(`${serverUrl}/fileshare/suggest-destination`, payload, { ...auth, timeout: 25_000 });
  const suggestions = Array.isArray(res.data?.suggestions) ? res.data.suggestions : [];
  return { suggestions };
}

/**
 * Tải (hoặc dùng lại) rồi mở. Trả `{ url, fileId, workspaceId, folderId, reused }`; lỗi → OpenFileFailure.
 * `display`: OpenDisplay — cửa sổ riêng (mặc định), tab thường, hoặc chỉ trả đường dẫn (--print).
 */
export async function openLocalFile(filePath, { workspace, folder, replace, display: displayMode = OpenDisplay.WINDOW, indexFile = OPEN_INDEX_FILE, onProgress } = {}) {
  if (!process.env.API_KEY) throw new OpenFileFailure(OpenFileError.NOT_LOGGED_IN);
  const local = readLocalFile(filePath);
  const serverUrl = missionServerUrl();
  const auth = missionAuthHeaders();
  const ws = await resolveWorkspace(serverUrl, auth, workspace);
  const workspaceId = String(ws.id || ws._id);
  const replaceFileId = replace ? String(replace).trim() : undefined;
  // Ghi đè tệp có sẵn: thư mục do tệp đó quyết định, bỏ qua --folder.
  const folderId = !replaceFileId && folder ? String(folder).trim() : undefined;
  const sha256 = fileSha256(local.buffer);
  const key = indexKey({ baseUrl: serverUrl, workspaceId, folderId, sha256 });

  const index = readOpenIndex(indexFile);
  const upload = (extra) => uploadToDrive(serverUrl, auth, { workspaceId, folderId, name: local.name, buffer: local.buffer, ...extra }, onProgress);
  let reusedId;
  let fileId;
  if (replaceFileId) {
    reusedId = await findReplaceUnchanged(serverUrl, auth, { index, baseUrl: serverUrl, workspaceId, sha256, fileId: replaceFileId });
    fileId = reusedId || await upload({ replaceFileId });
    dropIndexEntriesOfFile(index, { baseUrl: serverUrl, workspaceId, fileId: replaceFileId });
  } else {
    reusedId = await findReusable(serverUrl, auth, { index, key });
    fileId = reusedId || await upload({});
  }

  index[key] = { file_id: fileId, workspace_id: workspaceId, ...(folderId ? { folder_id: folderId } : {}), name: local.name, path: local.abs, opened_at: new Date().toISOString() };
  try { writeOpenIndex(index, indexFile); } catch { /* chỉ mất lần dùng lại sau */ }

  const url = driveOpenUrl(await resolveWebUrl(serverUrl), { fileId, workspaceId });
  await showUrl(url, displayMode, serverUrl);
  return { url, fileId, workspaceId, ...(folderId ? { folderId } : {}), reused: !!reusedId, name: local.name };
}

const isAuthRejected = (error) => (error?.cause?.response?.status ?? error?.response?.status) === 401;

/** Nút đăng nhập trên trang xem: đăng nhập qua trình duyệt, lưu khoá, tải tệp lên Drive, trả link trình soạn để chính cửa sổ đó chuyển sang. */
async function loginAndUpload(filePath, workspace, appWindow) {
  const serverUrl = missionServerUrl();
  if (!process.env.AIVIN_WEB_URL) process.env.AIVIN_WEB_URL = await resolveWebUrl(serverUrl);
  // Trang xem mở từ "Mở bằng AIVIN Bot": người dùng đang ở app desktop, không phải terminal.
  const apiKey = await browserLogin({ app: LoginApp.DESKTOP, serverUrl });
  saveGlobalApiKey(apiKey, serverUrl, await tryFetchWhoami(serverUrl, apiKey));
  process.env.API_KEY = apiKey;
  const { url } = await openLocalFile(filePath, { workspace, display: OpenDisplay.NONE });
  return appWindow ? appSurfaceUrl(url, serverUrl) : url;
}

let activePreviews = 0;

/** Chưa đăng nhập: trang chỉ-xem tại máy. Tiến trình sống tới khi mọi trang đã đóng. */
async function openViewOnly(filePath, { workspace, display: mode = OpenDisplay.WINDOW }) {
  const abs = readLocalFile(filePath).abs;
  const appWindow = mode === OpenDisplay.WINDOW && !!appWindowCommand('about:blank');
  activePreviews++;
  const { url } = await startPreviewServer({
    filePath: abs,
    serverUrl: missionServerUrl(),
    onLogin: () => loginAndUpload(abs, workspace, appWindow),
    onClosed: () => { if (--activePreviews === 0) process.exit(process.exitCode ?? 0); },
  });
  await showUrl(url, mode);
  return { url, name: path.basename(abs), viewOnly: true };
}

/** Lối vào của `aivin open`: đã đăng nhập → trình soạn trên Drive; chưa đăng nhập hoặc khoá đã bị thu hồi → trang chỉ-xem. */
export async function openFile(filePath, options = {}) {
  if (!process.env.API_KEY) return openViewOnly(filePath, options);
  try {
    return await openLocalFile(filePath, options);
  } catch (error) {
    if (!isAuthRejected(error)) throw error;
    delete process.env.API_KEY;
    return openViewOnly(filePath, options);
  }
}
