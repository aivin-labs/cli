import axios from 'axios';
import { APP_WINDOW_PARAM, DEVICE_API_PREFIX } from './remote/constants.mjs';
import { loadDeviceCredentials } from './remote/credentials.mjs';

/**
 * Địa chỉ web AIVIN cho CỬA SỔ APP do AIVIN Bot mở trên máy này: gắn mã máy nếu máy đã ghép với máy chủ đó, chưa ghép thì giữ nguyên.
 * Chỉ dùng cho địa chỉ mở ngay trên máy — không dùng cho link in ra / gửi đi (người khác mở sẽ không phải app của máy này).
 */
export async function appSurfaceUrl(url, serverUrl, { request = axios.post } = {}) {
  try {
    const credentials = loadDeviceCredentials(serverUrl);
    if (!credentials?.device_token) return url;
    const { data } = await request(`${credentials.server_url}${DEVICE_API_PREFIX}/app-window`, null, {
      headers: { 'x-aivin-device-token': credentials.device_token }, timeout: 3000, maxRedirects: 0,
    });
    if (!/^[A-Za-z0-9_-]{8,80}\.[A-Za-z0-9_-]{43}$/.test(data?.grant)) return url;
    const next = new URL(url);
    next.hash = `${next.hash ? `${next.hash.slice(1)}&` : ''}${APP_WINDOW_PARAM}=${data.grant}`;
    return next.toString();
  } catch {
    return url;
  }
}
