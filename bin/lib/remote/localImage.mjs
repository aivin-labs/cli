import fs from 'fs';
import os from 'os';
import path from 'path';
import { DeviceErrorCode, ToolGroup } from './constants.mjs';

/**
 * Sửa / tạo ảnh bằng tài khoản ChatGPT / Gemini (web) của người dùng, qua LightCode trên máy (`POST /connector/v1/image`). Công cụ nội bộ
 * (BE gọi thẳng); ảnh không đi vòng qua máy chủ. LightCode không bao giờ ghi đè: tên đã có thì tự thêm số, nên luôn dùng `path` trả về.
 */
const MAX_TIMEOUT_MS = 10 * 60_000;

export function buildLocalImageTool({ connector, resolve, display, undoOf, DeviceToolError, schema, str, num, fetchImpl = globalThis.fetch }) {
  const failed = (message, code = DeviceErrorCode.EXECUTION_FAILED) => new DeviceToolError(code, message);

  async function handler(args, ctx, env) {
    const conn = connector();
    if (!conn?.port || !conn?.key) throw failed('LightCode is not running on this computer', DeviceErrorCode.NOT_FOUND);
    if (!args.prompt || !args.destinationPath) throw failed('prompt and destinationPath are required', DeviceErrorCode.INVALID_ARGS);
    const source = args.sourcePath ? resolve(env, args.sourcePath) : null;
    const wanted = resolve(env, args.destinationPath);
    const limit = AbortSignal.timeout(Math.min(Number(args.timeout_ms) || ctx.timeoutMs || MAX_TIMEOUT_MS, MAX_TIMEOUT_MS));
    const res = await fetchImpl(`http://127.0.0.1:${conn.port}/connector/v1/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${conn.key}` },
      body: JSON.stringify({ prompt: String(args.prompt), output_path: wanted, ...(source ? { images: [source] } : {}) }),
      signal: ctx.signal ? AbortSignal.any([ctx.signal, limit]) : limit,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.ok || !body.path) throw failed(body?.error || `LightCode answered ${res.status}${body?.code ? ` (${body.code})` : ''}`);
    // Chỉ nhận tệp nằm đúng thư mục đã xin.
    if (path.dirname(path.resolve(body.path)) !== path.dirname(wanted)) throw failed('LightCode saved the picture somewhere unexpected');
    const undo = undoOf(args, env, 'write');
    undo?.created(path.resolve(body.path));
    undo?.commit();
    return { path: display(env, path.resolve(body.path)), bytes: fs.statSync(body.path).size, provider: body.provider };
  }

  return {
    name: 'llm.image', group: ToolGroup.FS_WRITE, internal: true, handler,
    lockKeys: (a, e) => [resolve(e, a.destinationPath || '')],
    description: "BE-only: edit or create a picture with the person's own ChatGPT / Gemini web account through LightCode. Never overwrites.",
    input_schema: schema({ prompt: str('what to make or change'), sourcePath: str('picture to edit'), destinationPath: str('new file'), timeout_ms: num('max 600000') }, ['prompt', 'destinationPath']),
  };
}

/**
 * Ảnh tạo cho chat trên AIVIN: LightCode lưu vào một thư mục tạm, CLI trả nội dung ảnh về BE rồi xoá — không để tệp nào trong thư mục
 * của người dùng. Chạy được với mọi LightCode có `/connector/v1/image`.
 */
export function buildLocalPictureTool({ connector, DeviceToolError, schema, str, num, fetchImpl = globalThis.fetch }) {
  const failed = (message, code = DeviceErrorCode.EXECUTION_FAILED) => new DeviceToolError(code, message);

  async function handler(args, ctx) {
    const conn = connector();
    if (!conn?.port || !conn?.key) throw failed('LightCode is not running on this computer', DeviceErrorCode.NOT_FOUND);
    if (!args.prompt) throw failed('prompt is required', DeviceErrorCode.INVALID_ARGS);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivin-picture-'));
    try {
      const limit = AbortSignal.timeout(Math.min(Number(args.timeout_ms) || ctx.timeoutMs || MAX_TIMEOUT_MS, MAX_TIMEOUT_MS));
      const res = await fetchImpl(`http://127.0.0.1:${conn.port}/connector/v1/image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${conn.key}` },
        body: JSON.stringify({ prompt: String(args.prompt), output_path: path.join(dir, 'picture.png'), ...(args.aspect_ratio ? { aspect_ratio: String(args.aspect_ratio) } : {}), ...(args.provider ? { provider: String(args.provider) } : {}) }),
        signal: ctx.signal ? AbortSignal.any([ctx.signal, limit]) : limit,
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.ok || !body.path) throw failed(body?.error || `LightCode answered ${res.status}${body?.code ? ` (${body.code})` : ''}`);
      if (path.dirname(path.resolve(body.path)) !== path.resolve(dir)) throw failed('LightCode saved the picture somewhere unexpected');
      return { data: fs.readFileSync(body.path).toString('base64'), mime_type: body.mime_type, provider: body.provider, model: body.model };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    name: 'llm.picture', group: ToolGroup.PROC, read_only: true, internal: true, handler,
    description: "BE-only: create a picture with the person's own ChatGPT / Gemini web account through LightCode and return its bytes. Nothing is kept on this computer.",
    input_schema: schema({ prompt: str('what to make'), aspect_ratio: str('like 16:9'), provider: str('chatgpt-web or gemini-web'), timeout_ms: num('max 600000') }, ['prompt']),
  };
}
