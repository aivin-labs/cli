import axios from 'axios';
import chalk from 'chalk';
import { requireProjectAndAuth } from './projectStore.mjs';
import { missionAuthHeaders, missionServerUrl } from './workspace.mjs';

// Tìm theo nghĩa + xếp hạng lại có thể phải tạo embedding — lâu hơn đọc kho ghi chú.
const BRAIN_SEARCH_TIMEOUT_MS = 60_000;
const MAX_QUERY_CHARS = 2_000;
const BRAIN_KINDS = ['knowledge', 'causality'];
// Cùng khoảng giá trị với máy chủ (BrainSearchDTO) — ngoài khoảng thì kẹp lại thay vì bị từ chối 400.
const LIMIT_RANGE = { min: 1, max: 5 };

function limitOption(raw) {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('"--limit" must be a positive whole number.');
  }
  return Math.min(LIMIT_RANGE.max, Math.max(LIMIT_RANGE.min, value));
}

function brainSearchFailureText(error, serverUrl) {
  const status = error.response?.status;
  if (status === 401) {
    return `Not logged in to ${serverUrl} (HTTP 401) — run \`aivin login\` first.`;
  }
  if (status === 404 && !error.response?.data?.message && !error.response?.data?.i18n) {
    return `This server does not support brain search yet (HTTP 404 on ${serverUrl}).`;
  }
  const reason = error.response?.data?.message || error.response?.data?.i18n || error.message || error.code || 'Unknown error';
  return `Failed to search project brain on ${serverUrl}: ${reason}`;
}

export async function projectBrainSearchCmd(options = {}) {
  const serverUrl = missionServerUrl();
  const projectId = requireProjectAndAuth(options, serverUrl);
  const kind = typeof options.kind === 'string' ? options.kind.trim().toLowerCase() : '';
  if (!BRAIN_KINDS.includes(kind)) {
    throw new Error(`"--kind" must be one of: ${BRAIN_KINDS.join(', ')}.`);
  }
  const query = typeof options.query === 'string' ? options.query.trim().slice(0, MAX_QUERY_CHARS) : '';
  if (!query) {
    throw new Error('"--query" is required.');
  }
  const limit = limitOption(options.limit);

  let res;
  try {
    res = await axios.post(
      `${serverUrl}/memory/project-search`,
      {
        kind,
        project_id: projectId,
        query,
        ...(options.workspace ? { workspace_id: String(options.workspace).trim() } : {}),
        ...(limit ? { limit } : {}),
      },
      { ...missionAuthHeaders(), timeout: BRAIN_SEARCH_TIMEOUT_MS },
    );
  } catch (error) {
    throw new Error(brainSearchFailureText(error, serverUrl), { cause: error });
  }

  const body = res.data?.data ?? res.data ?? {};
  const items = Array.isArray(body.items) ? body.items : [];
  const out = {
    kind: body.kind || kind,
    query: body.query || query,
    project_id: body.project_id || projectId,
    items,
    count: typeof body.count === 'number' ? body.count : items.length,
  };
  if (options.json) {
    console.log(JSON.stringify(out));
    return out;
  }
  if (!items.length) {
    console.log(chalk.yellow(`No ${out.kind} found for "${out.query}" in this project`));
    return out;
  }
  for (const item of items) {
    const source = item.source ? ` [${item.source}]` : '';
    console.log(`${chalk.bold(`(${item.score})`)}${source}\n${item.text}\n`);
  }
  return out;
}
