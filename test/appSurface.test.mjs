import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aivin-surface-home-'));
process.env.AIVIN_REMOTE_HOME = home;
process.env.AIVIN_TOKEN_STORE = 'file';
after(() => fs.rmSync(home, { recursive: true, force: true }));

const { appSurfaceUrl } = await import('../bin/lib/appSurface.mjs');
const { DEVICE_CREDENTIALS_FILE } = await import('../bin/lib/remote/constants.mjs');
const { serverKey } = await import('../bin/lib/servers.mjs');
const { launcherSource } = await import('../bin/lib/remote/desktop/index.mjs');

const SERVER = 'https://api.aivin.cloud';
const PAGE = 'https://app.aivin.cloud/drive?open_file=f1#anchor';
const grant = `dev-local.${'a'.repeat(43)}`;

test('asks the paired server for a grant and adds it to the fragment', async () => {
  const request = async (url, body, config) => {
    assert.equal(url, `${SERVER}/plugins/device-agent/app-window`);
    assert.equal(config.headers['x-aivin-device-token'], 'test-device-token');
    assert.equal(config.maxRedirects, 0);
    assert.equal(body, null);
    return { data: { grant } };
  };
  assert.equal(await appSurfaceUrl(PAGE, SERVER, { request }), PAGE);
  fs.writeFileSync(DEVICE_CREDENTIALS_FILE, JSON.stringify({
    version: 2, servers: {
      [serverKey(SERVER)]: { server_url: SERVER, device_id: 'dev-local', device_token: 'test-device-token', token_store: 'file' },
    },
  }));
  assert.equal(await appSurfaceUrl(PAGE, SERVER, { request }), `${PAGE}&aivin_app_window=${grant}`);
  assert.equal(await appSurfaceUrl(PAGE, 'https://api.aivin.vn', { request }), PAGE);
  assert.equal(await appSurfaceUrl(PAGE, SERVER, { request: async () => { throw new Error('offline'); } }), PAGE);
});

test('Windows launcher requests a grant for browser app mode and leaves the normal-tab fallback plain', () => {
  const source = launcherSource('C:\\h');
  assert.ok(source.includes('remote app-window-url'));
  assert.ok(source.includes('AppSurfaceUrl(url)'));
  assert.ok(source.includes('new ProcessStartInfo(url) { UseShellExecute = true }'));
});
