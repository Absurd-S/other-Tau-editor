import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { Page } from "@playwright/test";
import type { ViteDevServer } from "vite";
import type { nativeResourcePort } from "./native-resource-port";

export function mountStorage(
  current: Pick<ViteDevServer, "middlewares">,
  port: () => ReturnType<typeof nativeResourcePort>
) {
  const servers = new WeakMap<ReturnType<typeof nativeResourcePort>, Promise<number>>();
  current.middlewares.use("/replica-storage", (request, response) => {
    void (async () => {
      const header = request.headers["x-tau-plan"];
      if (typeof header !== "string") throw new Error("missing header");
      const currentPort = port();
      let server = servers.get(currentPort);
      if (!server) {
        server = currentPort.request<number>({ action: "storageServer" });
        servers.set(currentPort, server);
      }
      const outgoing = httpRequest(
        {
          host: "127.0.0.1",
          port: await server,
          path: "/io",
          method: "POST",
          headers: { "x-tau-plan": header },
        },
        reply => {
          response.statusCode = reply.statusCode ?? 500;
          reply.pipe(response);
        }
      );
      outgoing.on("error", () => {
        response.statusCode = 503;
        response.end();
      });
      request.pipe(outgoing);
    })().catch(error => {
      response.statusCode = 409;
      response.end(String(error.message));
    });
  });
}
export async function installStorageProtocol(page: Page) {
  if (!process.env.TAU_STORAGE_FAULT) return;
  await page.addInitScript(() => {
    // 同一站点可同时打开两种后端。拦截网络请求会干扰 Chromium 的同步跨源读页。
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(
          url,
          String(url).includes("runtime.worker")
            ? { ...options, name: "restricted-storage" }
            : options
        );
      }
    };
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {
        convertFileSrc: (file: string, protocol: string) => {
          if (file !== "io" || protocol !== "tauplan")
            throw new Error("unexpected validation protocol");
          return new URL("/replica-storage", location.origin).href;
        },
      },
    });
  });
}
export function workerRestriction() {
  if (!process.env.TAU_STORAGE_FAULT) return "";
  const fault = process.env.TAU_STORAGE_FAULT;
  const patch =
    fault === "missing"
      ? 'Object.defineProperty(navigator,"storage",{value:undefined});'
      : fault === "handle"
        ? 'FileSystemFileHandle.prototype.createSyncAccessHandle=async()=>{throw new DOMException("unsupported","NotSupportedError")};'
        : 'FileSystemDirectoryHandle.prototype.getFileHandle=async()=>{throw new DOMException("blocked","SecurityError")};';
  return 'if (self.name === "restricted-storage") {' + patch + "}";
}
export async function restrictWorker(page: Page, isolatedBuild?: string) {
  const patch = workerRestriction();
  if (!patch) return;
  await installStorageProtocol(page);
  if (!isolatedBuild) return;
  const directory = resolve(isolatedBuild, "assets");
  const workers = readdirSync(directory).filter(name => /^runtime\.worker-[\w-]+\.js$/.test(name));
  const [worker] = workers;
  if (!worker || workers.length !== 1)
    throw new Error("production Worker bundle missing or ambiguous");
  const file = resolve(directory, worker);
  const source = readFileSync(file, "utf8");
  if (!source.startsWith(patch)) writeFileSync(file, patch + "\n" + source);
}

// 只替换被测移动端与共享包的源码。桌面验证端和 HTTP 中继沿用同一测量工具。
export function baselineWorker() {
  const commit = process.env.TAU_STORAGE_BASELINE;
  if (!commit) return {};
  if (!/^[a-f0-9]{40}$/.test(commit) || process.env.TAU_STORAGE_FAULT)
    throw new Error("invalid OPFS baseline");
  const root = resolve("../..");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const paths = git(
    "diff",
    "--name-only",
    "--diff-filter=MD",
    commit,
    "--",
    "apps/mobile/src",
    "apps/mobile/validation/replication",
    "packages/database-replication/src"
  )
    .trim()
    .split("\n");
  const files = new Map(
    paths
      .filter(name => name.endsWith(".ts"))
      .map(name => [resolve(root, name), git("show", commit + ":" + name)])
  );
  if (!files.has(resolve(root, "apps/mobile/src/services/replica-worker/runtime.worker.ts")))
    throw new Error("baseline must predate the Worker storage change");
  const plugins = () => [
    {
      name: "storage-baseline",
      enforce: "pre" as const,
      load(id: string) {
        return files.get(id.split("?")[0]);
      },
    },
  ];
  return { plugins: plugins(), worker: { plugins } };
}
