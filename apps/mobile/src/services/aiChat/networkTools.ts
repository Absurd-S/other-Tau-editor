// 外部网络与视觉读图宿主工具：http_fetch（原生受控网络请求）与 read_image（多模态读图）。

import * as tauri from "../tauri";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

const ALLOWED_METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"] as const;
const SAFE_SESSION_METHODS = new Set(["GET", "HEAD"]);
const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const SENSITIVE_HEADER_RE = /auth|token|secret|key|pass|cookie|session/i;

export function maskHttpHeaderValue(name: string, value: string): string {
  if (!SENSITIVE_HEADER_RE.test(name)) return value;
  const trimmed = value.trim();
  const bearer = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
  if (bearer) {
    const token = bearer[2];
    const masked = token.length >= 12 ? `${token.slice(0, 4)}••••${token.slice(-3)}` : "••••••";
    return `${bearer[1]} ${masked}`;
  }
  return trimmed.length >= 12 ? `${trimmed.slice(0, 4)}••••${trimmed.slice(-3)}` : "••••••";
}

function isBlockedIpv4Text(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some(o => o < 0 || o > 255)) return true;
  const [a, b, c] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** 前端前置 URL 校验（真正的防绕过与 DNS 校验仍在原生 Rust ai_fetch.rs 强制执行） */
export function inspectHttpTarget(
  rawUrl: string
):
  | { ok: true; url: URL; host: string; path: string }
  | { ok: false; code: "INVALID_URL" | "BLOCKED_HOST"; message: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: "INVALID_URL", message: "无效的 URL 格式" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, code: "INVALID_URL", message: "仅支持 http:// 与 https:// 协议" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: "INVALID_URL", message: "不允许在 URL 中携带凭据" };
  }
  const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  const unbracketed = host.replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    unbracketed === "::1" ||
    unbracketed === "::" ||
    /^(?:f[cd][a-f0-9]{2}|fe[89ab][a-f0-9]):/.test(unbracketed) ||
    unbracketed.startsWith("::ffff:") ||
    isBlockedIpv4Text(unbracketed)
  ) {
    return {
      ok: false,
      code: "BLOCKED_HOST",
      message: `禁止访问本机或内网地址 (${parsed.hostname})`,
    };
  }
  return {
    ok: true,
    url: parsed,
    host: parsed.host,
    path: `${parsed.pathname}${parsed.search}` || "/",
  };
}

function parseNativeFetchError(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  const match = /^([A-Z_]+):\s*([\s\S]+)$/.exec(raw);
  return match ? failure(match[1], match[2].trim()) : failure("NETWORK_ERROR", raw);
}

export const httpFetchTool: HostTool = {
  name: "http_fetch",
  risk: "execute",
  description:
    "发送受控 HTTP(S) 网络请求并返回状态码、响应头与响应体。支持 GET/POST/PUT/DELETE/PATCH/HEAD/OPTIONS；原生层默认拦截本机/内网地址，单次响应上限 2 MB。写方法每次执行前均须用户显式确认。",
  inputSchema: objectSchema(
    {
      url: { type: "string", description: "完整的 http:// 或 https:// URL" },
      method: { type: "string", enum: [...ALLOWED_METHODS], description: "HTTP 方法，默认 GET" },
      headers: {
        type: "object",
        additionalProperties: true,
        description: "可选请求头键值对象",
      },
      body: { type: "string", description: "可选请求体字符串（仅非 GET/HEAD 生效）" },
      timeout: {
        type: "integer",
        minimum: 1000,
        maximum: 60000,
        description: "超时毫秒，默认 30000",
      },
    },
    ["url"]
  ),
  approvalPolicy: raw => {
    const input = (raw ?? {}) as Record<string, unknown>;
    const rawUrl = typeof input.url === "string" ? input.url : "";
    const inspected = inspectHttpTarget(rawUrl);
    if (!inspected.ok) {
      // 无效或被拦截的地址直接跳过确认，由 execute 立即返回结构化错误
      return { skipApproval: true };
    }
    const method = (typeof input.method === "string" ? input.method : "GET").toUpperCase();
    if (SAFE_SESSION_METHODS.has(method)) {
      return { scopeKey: `${method}:${inspected.url.origin}`, allowSession: true };
    }
    // POST / PUT / PATCH / DELETE / OPTIONS 每次均需显式确认，不写入会话免询问
    return { allowSession: false, forceAsk: true };
  },
  execute: async input => {
    const rawUrl = text(input, "url")?.trim() ?? "";
    const inspected = inspectHttpTarget(rawUrl);
    if (!inspected.ok) return failure(inspected.code, inspected.message, { url: rawUrl });

    const method = (text(input, "method") ?? "GET").toUpperCase();
    if (!(ALLOWED_METHODS as readonly string[]).includes(method)) {
      return failure("INVALID_METHOD", `不支持的 HTTP 方法：${method}`);
    }
    const headersObj =
      input.headers && typeof input.headers === "object" && !Array.isArray(input.headers)
        ? (input.headers as Record<string, unknown>)
        : {};
    const headers: Array<[string, string]> = Object.entries(headersObj)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, String(v)]);
    const body =
      typeof input.body === "string" && !SAFE_SESSION_METHODS.has(method) ? input.body : undefined;
    const timeoutMs = integer(input, "timeout") ?? 30_000;

    try {
      const response = await tauri.aiHttpFetch({
        url: inspected.url.toString(),
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        timeoutMs,
        responseMode: "text",
      });
      const responseHeaders = Object.fromEntries(response.headers);
      return ok({
        success: response.status >= 200 && response.status < 300,
        method,
        url: inspected.url.toString(),
        host: inspected.host,
        path: inspected.path,
        finalUrl: response.finalUrl,
        status: response.status,
        statusText: response.statusText,
        elapsedMs: response.elapsedMs,
        byteLength: response.byteLength,
        truncated: response.truncated,
        headers: responseHeaders,
        body: response.body,
      });
    } catch (error) {
      return parseNativeFetchError(error);
    }
  },
};

const MAX_INLINE_PREVIEW_BYTES = 24 * 1024;
const PREVIEW_CACHE_MAX = 40;
const MAX_PREVIEW_CACHE_BYTES = 24 * 1024 * 1024;
let cachedBytes = 0;
const readImagePreviewCache = new Map<string, string>();

/** 读取当前会话内存缓存的完整预览 dataUrl，避免把数 MB 原图写入持久化会话 JSONL */
export function getReadImagePreview(previewId: string | undefined): string | undefined {
  if (!previewId) return undefined;
  return readImagePreviewCache.get(previewId);
}

export function clearReadImagePreviewCache() {
  readImagePreviewCache.clear();
  cachedBytes = 0;
}

function storeReadImagePreview(dataUrl: string): string {
  const id = `imgprev_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  readImagePreviewCache.set(id, dataUrl);
  cachedBytes += dataUrl.length;
  while (readImagePreviewCache.size > PREVIEW_CACHE_MAX || cachedBytes > MAX_PREVIEW_CACHE_BYTES) {
    const oldest = readImagePreviewCache.keys().next().value;
    if (!oldest) break;
    cachedBytes -= readImagePreviewCache.get(oldest)?.length ?? 0;
    readImagePreviewCache.delete(oldest);
  }
  return id;
}

function verifiedImage(data: string, declaredMime?: string) {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const byteLength = Math.floor((data.length * 3) / 4) - padding;
  if (byteLength > MAX_IMAGE_BYTES) throw new Error("RESPONSE_TOO_LARGE: 图片体积超过 10 MiB 上限");
  if (
    !data ||
    data.length % 4 === 1 ||
    (padding && data.length % 4 !== 0) ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
  ) {
    throw new Error("UNSUPPORTED_FORMAT: 无效的 base64 图片");
  }
  const head = atob(data.slice(0, 24));
  let mimeType: string;
  if (head.startsWith("\x89PNG\r\n\x1a\n")) mimeType = "image/png";
  else if (head.startsWith("\xff\xd8\xff")) mimeType = "image/jpeg";
  else if (/^GIF8[79]a/.test(head)) mimeType = "image/gif";
  else if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") mimeType = "image/webp";
  else throw new Error("UNSUPPORTED_FORMAT: 无法识别图片，仅支持 PNG、JPEG、WebP 与 GIF");
  if (declaredMime && declaredMime !== mimeType) {
    throw new Error("UNSUPPORTED_FORMAT: 图片内容与声明的格式不符");
  }
  return { mimeType, data, byteLength, dataUrl: "data:" + mimeType + ";base64," + data };
}

/** 仅在浏览器可用时将远程或内联图片压成 <=128px 轻缩略图用于历史行展示，避免 JSONL 膨胀 */
async function createCompactThumbDataUrl(dataUrl: string): Promise<string | undefined> {
  if (typeof document === "undefined" || typeof Image === "undefined") return undefined;
  return new Promise(resolve => {
    const img = new Image();
    const timer = window.setTimeout(() => resolve(undefined), 1500);
    img.onload = () => {
      window.clearTimeout(timer);
      try {
        const maxSide = 128;
        const scale = Math.min(
          1,
          maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1)
        );
        const w = Math.max(1, Math.round((img.naturalWidth || maxSide) * scale));
        const h = Math.max(1, Math.round((img.naturalHeight || maxSide) * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(undefined);
        ctx.drawImage(img, 0, 0, w, h);
        const thumb = canvas.toDataURL("image/jpeg", 0.72);
        resolve(
          thumb !== dataUrl && thumb.length <= (MAX_INLINE_PREVIEW_BYTES * 4) / 3
            ? thumb
            : undefined
        );
      } catch {
        resolve(undefined);
      }
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      resolve(undefined);
    };
    img.src = dataUrl;
  });
}

function isLocalResourceImagePath(raw: string): boolean {
  if (!raw || raw.startsWith("data:") || /^https?:\/\//i.test(raw)) return false;
  if (raw.startsWith("file://") || /^tau-resource:[a-f0-9]{64}$/.test(raw)) return true;
  // 拒绝其他自定义协议（ftp:/javascript:/blob: 等）
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) return false;
  return true;
}

function parseImageDataUrl(raw: string) {
  const match = /^data:([^;]{1,64});base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(raw.trim());
  if (!match) {
    throw new Error("UNSUPPORTED_FORMAT: 仅支持 base64 编码的 data:image 图片");
  }
  const mimeType = match[1].toLowerCase().replace("image/jpg", "image/jpeg");
  if (!SUPPORTED_IMAGE_MIMES.has(mimeType)) {
    throw new Error(`UNSUPPORTED_FORMAT: 不支持 ${mimeType} 格式，仅支持 PNG、JPEG、WebP 与 GIF`);
  }
  const base64 = match[2].replace(/[\r\n]/g, "");
  return { ...verifiedImage(base64, mimeType), source: "data-url" as const };
}

/** 历史会话可能来自其他设备，只接受经过校验的轻量内联预览。 */
export function inlineImagePreview(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > (MAX_INLINE_PREVIEW_BYTES * 4) / 3 + 32) return;
  try {
    const image = parseImageDataUrl(value);
    return image.byteLength <= MAX_INLINE_PREVIEW_BYTES ? image.dataUrl : undefined;
  } catch {
    return undefined;
  }
}

export const readImageTool: HostTool = {
  name: "read_image",
  risk: "execute",
  approvalPolicy: (raw, context) => {
    // 不支持视觉输入时，执行器只返回模型切换提示，不应申请任何网络授权。
    if (context.model && !context.model.input.includes("image")) return { skipApproval: true };
    const path = text((raw ?? {}) as Record<string, unknown>, "path")?.trim() ?? "";
    if (!/^https?:\/\//i.test(path)) return { skipApproval: true };
    const target = inspectHttpTarget(path);
    if (!target.ok) return { skipApproval: true };
    return { scopeKey: "GET:" + target.url.origin, allowSession: true };
  },
  description:
    "读取本机应用资源图片（如 generate_image 产物）、远程 http(s) 图片 URL 或 data:image base64 并作为视觉输入返回给当前模型。仅支持 PNG/JPEG/WebP/GIF（<=10 MB），要求当前模型支持图片输入。",
  inputSchema: objectSchema(
    {
      path: {
        type: "string",
        description:
          "本机图片地址（如 generate_image 返回的 tau-resource 引用）、http(s) 图片 URL 或 data:image base64",
      },
    },
    ["path"]
  ),
  execute: async (input, context) => {
    const rawPath = text(input, "path")?.trim() ?? "";
    if (!rawPath) return failure("INVALID_ARGUMENTS", "必须提供有效的图片路径、URL 或 data:image");

    const displaySource = /^data:/i.test(rawPath) ? "data:image" : rawPath;
    const modelName = context.model?.name || context.model?.id || "当前模型";
    if (context.model && !context.model.input.includes("image")) {
      return failure(
        "MODEL_NO_VISION",
        `当前对话模型（${modelName}）不支持图片输入，请切换到支持视觉输入的模型后再试。`,
        {
          path: displaySource,
          modelId: context.model.id,
          modelName,
        }
      );
    }

    try {
      let loaded: {
        mimeType: string;
        data: string;
        byteLength: number;
        dataUrl: string;
        source: "data-url" | "remote-url" | "local-resource";
        resourceUrl?: string;
        status?: number;
      };

      if (/^data:/i.test(rawPath)) {
        loaded = parseImageDataUrl(rawPath);
      } else if (/^https?:\/\//i.test(rawPath)) {
        const inspected = inspectHttpTarget(rawPath);
        if (!inspected.ok) {
          return failure(inspected.code, inspected.message, { path: displaySource });
        }
        const response = await tauri.aiHttpFetch({
          url: inspected.url.toString(),
          method: "GET",
          timeoutMs: 30_000,
          maxBytes: MAX_IMAGE_BYTES,
          responseMode: "base64",
        });
        if (response.status < 200 || response.status >= 300) {
          return failure("IMAGE_FETCH_FAILED", `图片下载失败（HTTP ${response.status}）`, {
            path: displaySource,
            status: response.status,
            statusText: response.statusText,
          });
        }
        const contentType =
          response.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
        const mimeType = contentType
          .split(";")[0]
          .trim()
          .toLowerCase()
          .replace("image/jpg", "image/jpeg");
        if (!SUPPORTED_IMAGE_MIMES.has(mimeType)) {
          return failure(
            "UNSUPPORTED_FORMAT",
            `不支持 ${mimeType || "未知"} 格式，仅支持 PNG、JPEG、WebP 与 GIF（且单张不超过 10 MB）。`,
            {
              path: displaySource,
              status: response.status,
              contentType: mimeType || contentType,
              suggestion:
                mimeType === "image/svg+xml"
                  ? "可用 http_fetch 以文本方式读取 SVG 源码"
                  : undefined,
            }
          );
        }
        const data = response.bodyBase64 ?? "";
        if (!data) {
          return failure("IMAGE_FETCH_FAILED", "远程响应未返回有效图片内容", {
            path: displaySource,
          });
        }
        const image = verifiedImage(data, mimeType);
        if (response.truncated || image.byteLength !== response.byteLength) {
          return failure("IMAGE_FETCH_FAILED", "远程图片内容不完整", { path: displaySource });
        }
        loaded = {
          ...image,
          source: "remote-url",
          status: response.status,
        };
      } else if (isLocalResourceImagePath(rawPath)) {
        const localPath = rawPath.startsWith("file://")
          ? decodeURIComponent(new URL(rawPath).pathname)
          : rawPath;
        const base64 = (
          await tauri.readImageResource(context.session.databaseName, localPath, MAX_IMAGE_BYTES)
        ).replace(/[\r\n]/g, "");
        if (!base64) {
          return failure("IMAGE_READ_FAILED", "本机图片资源内容为空", { path: displaySource });
        }
        loaded = {
          ...verifiedImage(base64),
          source: "local-resource",
          resourceUrl: localPath,
        };
      } else {
        return failure(
          "INVALID_ARGUMENTS",
          "仅支持本机应用资源路径、http(s) 图片 URL 与 data:image base64 图片",
          { path: displaySource }
        );
      }

      const previewId = storeReadImagePreview(loaded.dataUrl);
      // 本地资源持久化存路径（由展示层按需从磁盘解码）；远程/dataUrl 仅持久化轻缩略图，不把数 MB base64 写进 JSONL
      const thumbDataUrl =
        loaded.source === "local-resource"
          ? undefined
          : await createCompactThumbDataUrl(loaded.dataUrl);
      const summary = {
        success: true,
        path: displaySource,
        source: loaded.source,
        mimeType: loaded.mimeType,
        byteLength: loaded.byteLength,
        modelName,
      };
      return {
        content: JSON.stringify(summary),
        modelContent: [
          {
            type: "text",
            text: `已读取图片（${loaded.mimeType}，${loaded.byteLength} bytes）。`,
          },
          {
            type: "image",
            data: loaded.data,
            mimeType: loaded.mimeType,
          },
        ],
        metadata: {
          imagePreview: {
            previewId,
            ...(loaded.resourceUrl ? { resourceUrl: loaded.resourceUrl } : {}),
            ...(thumbDataUrl ? { thumbDataUrl } : {}),
            mimeType: loaded.mimeType,
            byteLength: loaded.byteLength,
            path: displaySource,
            source: loaded.source,
            modelName,
          },
        },
      };
    } catch (error) {
      return parseNativeFetchError(error);
    }
  },
};

export const NETWORK_AND_VISION_TOOLS: readonly HostTool[] = [httpFetchTool, readImageTool];
