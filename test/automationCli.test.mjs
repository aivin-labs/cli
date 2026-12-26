import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));

async function withServer(handler, run) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, body });
      const { status = 200, json } = handler(req, body);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    server.close();
  }
}

const aivin = (baseUrl, args) => new Promise((resolve) => {
  execFile(process.execPath, [CLI, ...args], { env: { ...process.env, AIVIN_BASE_URL: baseUrl, API_KEY: 'test-key' } },
    (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
});

test('draft finds the workspace of the project and prints the job as one JSON object', async () => {
  const job = { id: 'j1', state: 'draft', revision: 'r' };
  await withServer(
    (req) => req.url === '/workspace/list'
      ? { json: [{ id: 'personal', agents: [{ id: 'a0' }], projects: [] }, { id: 'w1', agents: [{ id: 'a1' }], projects: [{ id: 'p1' }] }] }
      : { status: 201, json: job },
    async (url, requests) => {
      const out = await aivin(url, ['automation', 'draft', '--project=p1', '--ref=k1', '--prompt=hello', '--facts-key=facts', '--json']);
      assert.equal(out.code, 0, out.stderr);
      assert.deepEqual(JSON.parse(out.stdout.trim().split('\n').at(-1)), job);
      assert.deepEqual(requests.at(-1), {
        method: 'POST', url: '/automation/external/draft',
        body: { project_id: 'p1', workspace_id: 'w1', agent_id: 'a1', ref: 'k1', prompt: 'hello', background: true, facts_key: 'facts' },
      });
    },
  );
});

test('draft polls an accepted request and only prints the completed job', async () => {
  const job = { id: 'j1', state: 'draft', revision: 'r' };
  const pending = { draft_id: '9e20eb09-0fd5-4697-ab0c-7f9416516b18' };
  let checks = 0;
  await withServer(
    (req) => {
      if (req.url === '/workspace/list') return { json: [{ id: 'w1', agents: [{ id: 'a1' }], projects: [{ id: 'p1' }] }] };
      if (req.method === 'POST') return { status: 202, json: pending };
      return { json: ++checks === 1 ? pending : job };
    },
    async (url, requests) => {
      const out = await aivin(url, ['automation', 'draft', '--project=p1', '--ref=k1', '--prompt=hello', '--json']);
      assert.equal(out.code, 0, out.stderr);
      assert.deepEqual(JSON.parse(out.stdout.trim().split('\n').at(-1)), job);
      assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
      assert.deepEqual(requests.slice(-2).map((r) => r.url), Array(2).fill(`/automation/external/draft/${pending.draft_id}`));
    },
  );
});

test('a server without the route fails and says nothing was created', async () => {
  await withServer(
    () => ({ status: 404, json: { message: 'Cannot POST' } }),
    async (url) => {
      const out = await aivin(url, ['automation', 'activate', 'j1', '--revision=r', '--json']);
      assert.equal(out.code, 1);
      assert.match(out.stderr, /does not support/);
    },
  );
});

test('a missing job is reported with the server code, not as an old server', async () => {
  await withServer(
    () => ({ status: 404, json: { statusCode: 404, code: 'AUTOMATION.JOB_NOT_FOUND', message: 'Job not found' } }),
    async (url) => {
      const out = await aivin(url, ['automation', 'get', 'j1', '--json']);
      assert.equal(out.code, 1);
      assert.match(out.stderr, /Job not found \[AUTOMATION\.JOB_NOT_FOUND\]/);
      assert.doesNotMatch(out.stderr, /does not support/);
    },
  );
});

test('a test send that is not verified exits non-zero but still prints the result', async () => {
  const result = { sent: true, verified: false, detail: 'not read back' };
  await withServer(
    () => ({ status: 201, json: result }),
    async (url) => {
      const out = await aivin(url, ['automation', 'test', 'j1', '--to=Me', '--revision=r', '--json']);
      assert.equal(out.code, 1);
      assert.match(out.stdout, /not read back/);
    },
  );
});

test('preview runs in the background and prints only the finished result', async () => {
  const preview = { messages: [{ app: 'facebook', recipient: 'Group', text: 'hello' }], condition_met: true, revision: 'r' };
  const pending = { task_id: 't1' };
  let checks = 0;
  await withServer(
    (req) => {
      if (req.method === 'POST') return { status: 202, json: pending };
      return { json: ++checks === 1 ? pending : preview };
    },
    async (url, requests) => {
      const out = await aivin(url, ['automation', 'preview', 'j1', '--json']);
      assert.equal(out.code, 0, out.stderr);
      assert.deepEqual(JSON.parse(out.stdout.trim().split('\n').at(-1)), preview);
      assert.deepEqual(requests[0], { method: 'POST', url: '/automation/external/j1/preview', body: { background: true } });
      assert.deepEqual(requests.slice(1).map((r) => `${r.method} ${r.url}`), Array(2).fill('GET /automation/external/j1/task/t1'));
    },
  );
});

test('a background test send is polled, not sent again, and keeps its exit code', async () => {
  const result = { sent: true, verified: false, detail: 'not read back' };
  await withServer(
    (req) => (req.method === 'POST' ? { status: 202, json: { task_id: 't2' } } : { json: result }),
    async (url, requests) => {
      const out = await aivin(url, ['automation', 'test', 'j1', '--to=Me', '--revision=r', '--json']);
      assert.equal(out.code, 1);
      assert.match(out.stdout, /not read back/);
      assert.deepEqual(requests[0].body, { to: 'Me', revision: 'r', background: true });
      assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
    },
  );
});

test('a background preview that fails reports the server code', async () => {
  await withServer(
    (req) => (req.method === 'POST'
      ? { status: 202, json: { task_id: 't3' } }
      : { status: 503, json: { statusCode: 503, code: 'AUTOMATION.EXTERNAL_TASK_FAILED', message: 'Preview failed' } }),
    async (url) => {
      const out = await aivin(url, ['automation', 'preview', 'j1', '--json']);
      assert.equal(out.code, 1);
      assert.match(out.stderr, /check the preview: Preview failed \[AUTOMATION\.EXTERNAL_TASK_FAILED\]/);
    },
  );
});
