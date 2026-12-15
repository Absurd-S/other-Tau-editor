import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { session, type WebContents } from "electron";

// 仅在此内存分区拦截 HTTP，不监听本机端口，也不挂载资源目录。
const partition = "tau-local-html";
const policy = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

interface Preview {
  owner: WebContents;
  filename: string;
  contentType: string;
  check: () => void;
  controller: AbortController;
}
const previews = new Map<string, Preview>();
const owners = new WeakSet<WebContents>();
let initialized = false;

function prepareSession() {
  if (initialized) return;
  const isolated = session.fromPartition(partition, { cache: false });
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  isolated.on("will-download", event => event.preventDefault());
  isolated.webRequest.onBeforeRequest((request, reply) => {
    const preview = previews.get(request.url);
    reply({
      cancel:
        !preview ||
        request.method !== "GET" ||
        request.resourceType !== "mainFrame" ||
        request.webContents?.hostWebContents !== preview.owner,
    });
  });
  isolated.protocol.handle("http", request => {
    const preview = previews.get(request.url);
    if (!preview || request.method !== "GET") return Response.error();
    try {
      preview.check();
      const stream = createReadStream(preview.filename, {
        signal: AbortSignal.any([preview.controller.signal, request.signal]),
      });
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
        headers: {
          "Content-Type": preview.contentType,
          "Content-Security-Policy": policy,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "X-DNS-Prefetch-Control": "off",
        },
      });
    } catch {
      return Response.error();
    }
  });
  initialized = true;
}

export function releaseHtmlPreview(owner: WebContents, url: string) {
  const preview = previews.get(url);
  if (preview?.owner !== owner) return;
  previews.delete(url);
  preview.controller.abort();
}

export function createHtmlPreview(
  owner: WebContents,
  filename: string,
  check: () => void,
  contentType: string
) {
  prepareSession();
  if (!owners.has(owner)) {
    owners.add(owner);
    const releaseAll = () => {
      for (const url of previews.keys()) releaseHtmlPreview(owner, url);
    };
    owner.once("destroyed", releaseAll);
    owner.on("render-process-gone", releaseAll);
    owner.on("did-start-navigation", details => {
      if (details.isMainFrame && !details.isSameDocument) releaseAll();
    });
    owner.on("will-attach-webview", (event, preferences, params) => {
      if (params.partition !== partition) return;
      if (previews.get(params.src)?.owner !== owner) {
        event.preventDefault();
        return;
      }
      delete preferences.preload;
      preferences.nodeIntegration = false;
      preferences.contextIsolation = true;
      preferences.sandbox = true;
      preferences.webSecurity = true;
    });
    owner.on("did-attach-webview", (_event, guest) => {
      if (guest.session !== session.fromPartition(partition)) return;
      guest.setWindowOpenHandler(() => ({ action: "deny" }));
      guest.on("will-navigate", event => event.preventDefault());
      guest.on("will-frame-navigate", event => event.preventDefault());
    });
  }
  const url = "http://localhost/" + randomUUID() + "/index.html";
  previews.set(url, { owner, filename, contentType, check, controller: new AbortController() });
  return { url, partition };
}
