import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type {
  CapturedSourceConfiguration,
  CapturedSourceReceipt,
  CapturedSourceTail,
} from "@tau/database-replication/captured-source";

export function prepareNativeResourceExecutable(log: string): string {
  const run = spawnSync(
    process.execPath,
    [
      resolve("../mobile/scripts/run-native-validation.mjs"),
      "test",
      "--manifest-path",
      "apps/mobile/src-tauri/Cargo.toml",
      "--lib",
      "--no-run",
      "--message-format=json",
    ],
    {
      cwd: resolve("../.."),
      env: process.env,
      encoding: "utf8",
      timeout: 90000,
      maxBuffer: 16 * 1024 * 1024,
    }
  );
  appendFileSync(log, (run.stdout ?? "") + (run.stderr ?? ""));
  if (run.error || run.status !== 0)
    throw run.error ?? new Error("native validation executable did not build");
  const executables: string[] = [];
  for (const line of run.stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    const value: unknown = JSON.parse(line);
    if (
      value &&
      typeof value === "object" &&
      Reflect.get(value, "reason") === "compiler-artifact" &&
      typeof Reflect.get(value, "executable") === "string"
    )
      executables.push(Reflect.get(value, "executable"));
  }
  if (executables.length !== 1) throw new Error("native validation executable is ambiguous");
  return executables[0];
}

export const nativeResourceDirectory = (directory: string, source: string) =>
  join(directory, "replica-resources", createHash("sha256").update(source).digest("hex"));

export async function nativeCaptureTail(
  port: { request<T>(input: unknown): Promise<T> },
  configuration: CapturedSourceConfiguration,
  input: { expected: string; after: string }
): Promise<CapturedSourceTail> {
  const result = await port.request<
    | { status: "snapshot-required" }
    | {
        status: "ready";
        stamp: string;
        sequences: Record<string, string>;
        batches: { receipt: CapturedSourceReceipt; bytes: string }[];
      }
  >({ action: "tail", request: { scope: { database: "library", configuration }, ...input } });
  return result.status === "snapshot-required"
    ? result
    : {
        ...result,
        batches: result.batches.map(batch => ({
          ...batch,
          bytes: Buffer.from(batch.bytes, "base64"),
        })),
      };
}

export function nativeResourcePort(
  directory: string,
  log: string,
  options?: {
    test: string;
    environment: Record<string, string>;
    marker: string;
    executable?: string;
  }
) {
  const marker = options?.marker ?? "TAU_NATIVE_RESOURCE_REPLY:";
  const fixture = options?.test ?? "replica_resource_files::tests::native_resource_ports";
  const arguments_ = ["--include-ignored", "--nocapture", "--test-threads=1"];
  const child = spawn(
    options?.executable ?? process.execPath,
    options?.executable
      ? [fixture, ...arguments_]
      : [
          resolve("../mobile/scripts/run-native-validation.mjs"),
          "test",
          "--manifest-path",
          "apps/mobile/src-tauri/Cargo.toml",
          "--lib",
          fixture,
          "--",
          ...arguments_,
        ],
    {
      cwd: resolve("../.."),
      env: { ...process.env, TAU_NATIVE_RESOURCE_DIRECTORY: directory, ...options?.environment },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  let current:
      | {
          action: unknown;
          startedAt: number;
          resolve: (value: unknown) => void;
          reject: (error: Error) => void;
        }
      | undefined,
    closed = false;
  let fragments: Buffer[] = [],
    length = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      if (end < 0) {
        const tail = chunk.subarray(start);
        fragments.push(tail);
        length += tail.length;
        break;
      }
      const part = chunk.subarray(start, end);
      // 按字节拼完整行，避免重复扫描大映像并截断跨块的UTF-8字符。
      const line = (
        fragments.length ? Buffer.concat([...fragments, part], length + part.length) : part
      ).toString("utf8");
      fragments = [];
      length = 0;
      start = end + 1;
      const markerStart = line.indexOf(marker);
      if (markerStart < 0) continue;
      const value = JSON.parse(line.slice(markerStart + marker.length)) as {
          ok?: unknown;
          error?: string;
        },
        waiting = current;
      current = undefined;
      if (!waiting) throw new Error("unexpected native resource reply");
      appendFileSync(
        log,
        JSON.stringify({
          action: waiting.action,
          at: Date.now(),
          durationMs: Date.now() - waiting.startedAt,
          replyBytes: line.length,
          error: value.error,
        }) + "\n"
      );
      if (value.error) waiting.reject(new Error(value.error));
      else waiting.resolve(value.ok);
    }
  });
  child.stderr.on("data", chunk => appendFileSync(log, chunk));
  let failure: Error | undefined;
  const exited = new Promise<number | null>(done => {
    child.on("error", error => {
      closed = true;
      failure = error;
      current?.reject(error);
      done(null);
    });
    child.on("exit", code => {
      closed = true;
      const error = new Error(`native resource peer exited ${code}`);
      if (code !== 0) failure ??= error;
      current?.reject(failure ?? error);
      done(code);
    });
  });
  let tail: Promise<unknown> = Promise.resolve();
  let pages: ReturnType<typeof createServer> | undefined;
  const port = {
    pid: child.pid,
    get running() {
      return !closed;
    },
    request<T>(input: unknown): Promise<T> {
      const task = tail.then(
        () =>
          new Promise<T>((resolve, reject) => {
            if (closed || current) {
              reject(failure ?? new Error("native resource peer unavailable"));
              return;
            }
            const purpose = (input as { payload?: { purpose?: unknown } }).payload?.purpose;
            const streamCommand = (input as { payload?: { command?: unknown } }).payload?.command;
            current = {
              startedAt: Date.now(),
              action: [
                (input as { action?: unknown }).action,
                (input as { request?: { request?: { action?: unknown }; action?: unknown } })
                  .request?.request?.action ??
                  (input as { request?: { action?: unknown } }).request?.action ??
                  (typeof streamCommand === "string" &&
                  ["open", "write", "commit", "release"].includes(streamCommand)
                    ? streamCommand
                    : undefined) ??
                  (typeof purpose === "string" &&
                  ["capture", "receive", "bootstrap", "upgrade"].includes(purpose)
                    ? purpose
                    : undefined),
              ],
              resolve: value => resolve(value as T),
              reject,
            };
            child.stdin.write(JSON.stringify(input) + "\n");
          })
      );
      tail = task.catch(() => undefined);
      return task.then(async value => {
        if (
          !value ||
          typeof value !== "object" ||
          Reflect.get(value, "status") !== "pages" ||
          Reflect.has(value, "url")
        )
          return value;
        if (!pages) {
          pages = createServer(async (request, response) => {
            response.setHeader("Access-Control-Allow-Origin", "*");
            response.setHeader("Access-Control-Allow-Headers", "x-tau-pages");
            response.setHeader("Access-Control-Max-Age", "600");
            response.setHeader("Cache-Control", "no-store");
            if (request.method === "OPTIONS") return response.end();
            try {
              const range = JSON.parse(String(request.headers["x-tau-pages"]));
              const data = await port.request<string>({ action: "pagesRead", range });
              response.end(Buffer.from(data, "base64"));
            } catch {
              response.writeHead(409).end();
            }
          });
          const server = pages;
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          });
        }
        const address = pages.address();
        if (!address || typeof address === "string") throw new Error("page bridge unavailable");
        return Object.assign(value, { url: "http://127.0.0.1:" + address.port + "/pages" });
      });
    },
    async crash() {
      await tail;
      if (!options?.executable || !child.kill("SIGKILL"))
        throw new Error("fixture did not terminate");
      await exited;
      pages?.close();
    },
    async close() {
      await tail;
      pages?.close();
      if (!closed) child.stdin.end(JSON.stringify({ action: "stop" }) + "\n");
      const code = await exited;
      if (code !== 0) throw failure ?? new Error(`native resource peer exited ${code}`);
    },
  };
  return port;
}
