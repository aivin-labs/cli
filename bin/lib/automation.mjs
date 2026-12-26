import axios from 'axios';
import chalk from 'chalk';
import { setTimeout as delay } from 'node:timers/promises';
import { listWorkspaces, missionAuthHeaders, missionServerUrl, resolveAgentId, resolveWorkspace } from './workspace.mjs';

/**
 * `aivin automation draft|get|preview|test|activate|pause` — dựng nhiệm vụ tự động ở trạng thái NHÁP, xem trước, gửi thử, rồi mới bật.
 * Route `/automation/external/*` tách riêng: máy chủ cũ trả 404 thay vì tạo nhiệm vụ chạy thật.
 */

const ROUTE = '/automation/external';
const READ_TIMEOUT_MS = 60_000;
/** Dựng nháp và xem trước phải chờ model; gửi thử chờ cả lượt gửi + đọc lại trên trình duyệt. */
const COMPOSE_TIMEOUT_MS = 180_000;
const POLL_INTERVAL_MS = 2_000;
/** Lượt hỏi cuối sát hạn vẫn đủ thời gian nhận trả lời: máy chủ chỉ trả kết quả chạy nền một lần. */
const POLL_MIN_TIMEOUT_MS = 10_000;
const SEND_TIMEOUT_MS = 600_000;

function required(options, name, flag = name) {
  const value = typeof options?.[name] === 'string' ? options[name].trim() : '';
  if (!value) throw new Error(`"--${flag}" is required.`);
  return value;
}

function assertLoggedIn(serverUrl) {
  if (!process.env.API_KEY) throw new Error(`Not logged in to ${serverUrl} — run \`aivin login\` first.`);
}

function failureText(action, error, serverUrl) {
  const { status, data } = error.response ?? {};
  if (status === 401) return `Not logged in to ${serverUrl} (HTTP 401) — run \`aivin login\` first.`;
  // 404 không kèm mã lỗi nghiệp vụ (`code`) = máy chủ chưa có route này.
  if (status === 404 && !data?.code) {
    return `${serverUrl} does not support \`aivin automation\` yet — update the server. Nothing was created or sent.`;
  }
  const message = data?.message || error.message || error.code || 'Unknown error';
  const reason = [Array.isArray(message) ? message.join(', ') : message, ...(data?.errors ?? [])].join(' — ');
  return `Failed to ${action}: ${reason}${data?.code ? ` [${data.code}]` : ''}`;
}

async function call(action, { method = 'post', path, body, timeout = READ_TIMEOUT_MS }) {
  const serverUrl = missionServerUrl();
  assertLoggedIn(serverUrl);
  try {
    const res = await axios({ method, url: `${serverUrl}${ROUTE}/${path}`, data: body, timeout, ...missionAuthHeaders() });
    return res.data?.data ?? res.data;
  } catch (error) {
    throw new Error(failureText(action, error, serverUrl), { cause: error });
  }
}

const jobPath = (id, action) => `${encodeURIComponent(String(id).trim())}${action ? `/${action}` : ''}`;

/**
 * Máy chủ nhận việc rồi trả mã chờ (`ticket`): hỏi lại tới khi có kết quả, để không request nào bị giữ quá giới hạn proxy (HTTP 524).
 * Máy chủ cũ trả thẳng kết quả.
 */
async function awaitResult(first, { ticket, pathOf, action, deadline, stillRunning }) {
  let out = first;
  while (out[ticket]) {
    const path = pathOf(encodeURIComponent(out[ticket]));
    await delay(Math.max(0, Math.min(POLL_INTERVAL_MS, deadline - Date.now())));
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(stillRunning);
    out = await call(action, { method: 'get', path, timeout: Math.max(POLL_MIN_TIMEOUT_MS, Math.min(READ_TIMEOUT_MS, remaining)) });
  }
  return out;
}

/** Xem trước / gửi thử chạy nền trên máy chủ. */
async function runTask(id, name, { action, checkAction, body, timeout, stillRunning }) {
  const deadline = Date.now() + timeout;
  const first = await call(action, { path: jobPath(id, name), body: { ...body, background: true }, timeout });
  return awaitResult(first, { ticket: 'task_id', pathOf: (task) => jobPath(id, `task/${task}`), action: checkAction, deadline, stillRunning });
}

function print(out, options, render) {
  if (options.json) console.log(JSON.stringify(out));
  else render(out);
  return out;
}

function renderJob(job) {
  console.log(`${chalk.bold(job.name)}  ${chalk.gray(`(${job.id})`)}  ${job.state}`);
  if (job.schedule?.label) console.log(chalk.gray(`   Schedule: ${job.schedule.label}${job.schedule.next_run ? ` — next ${job.schedule.next_run}` : ''}`));
  if (job.delivery) console.log(chalk.gray(`   Sends to: ${job.delivery.recipient} (${job.delivery.app})`));
  for (const channel of job.channels ?? []) console.log(chalk.gray(`   Channel: ${channel.label} — ${channel.connected ? 'connected' : 'not connected'}`));
  console.log(chalk.gray(`   Revision: ${job.revision}`));
  console.log(chalk.gray(`   ${job.url}`));
}

/** Workspace chứa dự án (bỏ `--workspace` vẫn tìm đúng, không mặc định về workspace cá nhân). */
export function findProjectWorkspace(workspaces, projectId) {
  const match = workspaces.find((w) => (w.projects ?? []).some((p) => String(p.id || p._id) === projectId));
  if (!match) throw new Error(`Project "${projectId}" was not found in any of your workspaces.`);
  return match;
}

export async function automationDraftCmd(options = {}) {
  const projectId = required(options, 'project');
  const ref = required(options, 'ref');
  const prompt = required(options, 'prompt');
  const serverUrl = missionServerUrl();
  assertLoggedIn(serverUrl);
  const authHeaders = missionAuthHeaders();
  const workspace = options.workspace
    ? await resolveWorkspace(serverUrl, authHeaders, options.workspace)
    : findProjectWorkspace(await listWorkspaces(serverUrl, authHeaders), projectId);

  const deadline = Date.now() + COMPOSE_TIMEOUT_MS;
  const accepted = await call('save the draft', {
    path: 'draft',
    timeout: COMPOSE_TIMEOUT_MS,
    body: {
      project_id: projectId,
      workspace_id: workspace.id || workspace._id,
      agent_id: resolveAgentId(workspace, options.agent),
      ref,
      prompt,
      background: true,
      ...(options.schedule ? { schedule: options.schedule } : {}),
      ...(options.factsKey ? { facts_key: options.factsKey } : {}),
    },
  });
  const job = await awaitResult(accepted, {
    ticket: 'draft_id',
    pathOf: (draft) => `draft/${draft}`,
    action: 'check the draft',
    deadline,
    stillRunning: 'AIVIN is still preparing the draft. Run the same command with the same --ref to check it again.',
  });
  return print(job, options, renderJob);
}

export async function automationGetCmd(id, options = {}) {
  const job = await call('read the job', { method: 'get', path: jobPath(id) });
  return print(job, options, renderJob);
}

export async function automationPreviewCmd(id, options = {}) {
  const preview = await runTask(id, 'preview', {
    action: 'preview the job',
    checkAction: 'check the preview',
    timeout: COMPOSE_TIMEOUT_MS,
    stillRunning: 'AIVIN is still preparing the preview. Run the same command again to check it.',
  });
  return print(preview, options, (out) => {
    for (const m of out.messages ?? []) console.log(`${chalk.bold(`${m.app} → ${m.recipient}`)}\n${m.text}\n`);
    if (out.condition_met === false) console.log(chalk.yellow('The send condition is not met right now: a run would send nothing.'));
    console.log(chalk.gray(`Revision: ${out.revision}`));
  });
}

export async function automationTestCmd(id, options = {}) {
  const to = required(options, 'to');
  const revision = required(options, 'revision');
  const result = await runTask(id, 'test', {
    action: 'send the test',
    checkAction: 'check the test',
    body: { to, revision },
    timeout: SEND_TIMEOUT_MS,
    stillRunning: 'AIVIN is still sending the test. Run the same command again to check it.',
  });
  print(result, options, (out) => console.log(`${out.verified ? '✅' : '❌'} ${out.detail}`));
  // Chưa gửi được / chưa xác minh được là thất bại với script, dù máy chủ trả lời bình thường.
  if (!result.verified) process.exitCode = 1;
  return result;
}

export async function automationActivateCmd(id, options = {}) {
  const revision = required(options, 'revision');
  const job = await call('turn the job on', { path: jobPath(id, 'activate'), body: { revision } });
  return print(job, options, renderJob);
}

export async function automationPauseCmd(id, options = {}) {
  const job = await call('pause the job', { path: jobPath(id, 'pause') });
  return print(job, options, renderJob);
}

export async function automationChannelsCmd(id, options = {}) {
  const out = await call('read the channels', { method: 'get', path: jobPath(id, 'channels') });
  return print(out, options, (o) => {
    for (const channel of o.channels ?? []) console.log(`${channel.label} — ${channel.connected ? 'connected' : 'not connected'}`);
  });
}

export async function automationResumeCmd(id, options = {}) {
  const job = await call('resume the job', { path: jobPath(id, 'resume') });
  return print(job, options, renderJob);
}

export async function automationRunCmd(id, options = {}) {
  const revision = required(options, 'revision');
  const out = await call('run the job once', { path: jobPath(id, 'run'), body: { revision } });
  return print(out, options, () => console.log(`Run started for job ${out.id}. It may really send to the delivery target.`));
}

export async function automationOutputsCmd(id, options = {}) {
  const query = options.since ? `?since=${encodeURIComponent(options.since)}` : '';
  const out = await call('read the results', { method: 'get', path: `${jobPath(id, 'outputs')}${query}` });
  return print(out, options, (o) => {
    for (const item of o.outputs ?? []) console.log(`${chalk.gray(item.at)}  ${chalk.bold(item.title)}`);
  });
}

export async function automationFeedTokenCmd(id, options = {}) {
  const out = await call('create the read key', { path: jobPath(id, 'feed-token') });
  return print(out, options, (o) => {
    console.log(o.token);
    console.log(chalk.gray(`Send header x-client-slug: ${o.client}`));
    console.log(chalk.gray('Shown once. It only reads the results of this job; creating a new one replaces it.'));
  });
}
