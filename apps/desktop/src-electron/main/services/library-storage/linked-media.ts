import { randomUUID } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import { pipeline } from "node:stream/promises";
import type { WebContents } from "electron";
import type { RequestHandler } from "express";
import { resolveCorsOrigin } from "../../modules/server-access";

import type database from "../../modules/database";
interface Link {
  databaseName?: string;
  path: string;
  paths: Map<string, string>;
  identity: string;
  current: () => void;
  streams: Set<AbortController>;
}
const links = new Map<string, Link>();
const owners = new WeakMap<WebContents, Map<string, string>>();

function remove(token: string) {
  const link = links.get(token);
  links.delete(token);
  link?.paths.delete(link.path);
  for (const stream of link?.streams ?? []) stream.abort();
}

let observing = false;
export function observeMediaLibraries(host: typeof database) {
  if (observing) return;
  observing = true;
  host.onDatabaseClosing(name => {
    for (const [token, link] of links) if (link.databaseName === name) remove(token);
  });
  host.onDatabaseConnected(() => {
    for (const [token, link] of links) {
      try {
        link.current();
      } catch {
        remove(token);
      }
    }
  });
}

function ownerLinks(owner: WebContents) {
  const existing = owners.get(owner);
  if (existing) return existing;
  const paths = new Map<string, string>();
  owners.set(owner, paths);
  const clear = () => {
    owner.off("did-start-navigation", navigate);
    owner.off("destroyed", clear);
    owner.off("render-process-gone", clear);
    owners.delete(owner);
    for (const token of paths.values()) remove(token);
    paths.clear();
  };
  const navigate = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (details.isMainFrame && !details.isSameDocument) clear();
  };
  owner.on("did-start-navigation", navigate);
  owner.once("destroyed", clear);
  owner.once("render-process-gone", clear);
  return paths;
}

function identity(info: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  ctimeNs: bigint;
  isFile(): boolean;
}) {
  if (!info.isFile()) throw new Error("媒体源不是普通文件");
  return [info.dev, info.ino, info.size, info.ctimeNs].join(":");
}

/** 仅为当前窗口选定的库外媒体生成不含路径的地址。实际请求不能指定文件。 */
export async function linkMedia(
  owner: WebContents,
  filename: string,
  check: (path: string) => void,
  databaseName?: string
) {
  if (
    !isAbsolute(filename) ||
    !/^\.(?:png|jpe?g|gif|webp|bmp|avif|svg|ico|heic|mp3|wav|ogg|opus|m4a|aac|flac|mp4|webm|mov|mkv|avi|ogv|m4v)$/i.test(
      extname(filename)
    )
  )
    throw new Error("请使用媒体文件，网页请使用 HTML 预览");
  const paths = ownerLinks(owner);
  if (!(await lstat(filename)).isFile()) throw new Error("仅支持预览普通媒体文件");
  const path = await realpath(filename);
  if (extname(path).toLowerCase() !== extname(filename).toLowerCase())
    throw new Error("媒体路径与实际格式不一致");
  const original = identity(await lstat(path, { bigint: true }));
  const current = () => {
    if (owner.isDestroyed() || owners.get(owner) !== paths) throw new Error("预览窗口已关闭");
    check(path);
  };
  current();
  const prior = paths.get(path);
  if (prior) {
    const old = links.get(prior);
    if (old?.identity === original) {
      try {
        old.current();
        return prior;
      } catch {
        /* 原库已切换。 */
      }
    }
    remove(prior);
  }
  const token = randomUUID();
  paths.set(path, token);
  links.set(token, { databaseName, path, paths, identity: original, current, streams: new Set() });
  return token;
}

export function linkedMediaFiles(devOrigin: string | null): RequestHandler {
  return (req, res) => {
    const token = req.path.slice(1);
    const link = links.get(token);
    const origin = req.headers.origin;
    const allowed = resolveCorsOrigin(origin, devOrigin);
    if (
      !link ||
      (origin && !allowed && origin !== "file://") ||
      !["GET", "HEAD", "OPTIONS"].includes(req.method)
    ) {
      res.sendStatus(404);
      return;
    }
    if (allowed) res.setHeader("Access-Control-Allow-Origin", allowed);
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Headers", "Range");
      res.status(204).end();
      return;
    }
    const controller = new AbortController();
    link.streams.add(controller);
    void (async () => {
      try {
        link.current();
      } catch (error) {
        remove(token);
        throw error;
      }
      const file = await open(link.path, "r");
      try {
        const info = await file.stat({ bigint: true });
        link.current();
        if (links.get(token) !== link || identity(info) !== link.identity)
          throw new Error("媒体源已变化");
        const size = Number(info.size);
        res.set({
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range",
        });
        res.type(extname(link.path));
        const ranges = req.range(size);
        if (ranges === -1) {
          res.set("Content-Range", `bytes */${size}`).status(416).end();
          return;
        }
        const range =
          Array.isArray(ranges) && ranges.type === "bytes" && ranges.length === 1
            ? ranges[0]
            : undefined;
        if (range)
          res.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`).status(206);
        res.set("Content-Length", String(range ? range.end - range.start + 1 : size));
        if (req.method === "HEAD" || !size) {
          res.end();
          return;
        }
        await pipeline(file.createReadStream(range), res, { signal: controller.signal });
      } finally {
        await file.close();
      }
    })()
      .catch(() => {
        if (!res.headersSent && !res.destroyed) res.sendStatus(404);
        else res.destroy();
      })
      .finally(() => link.streams.delete(controller));
  };
}
