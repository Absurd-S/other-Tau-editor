import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";

export function nativeCachePort(directory: string) {
  const binary = process.env.TAU_NATIVE_CACHE_RECOVERY_BIN;
  if (!binary) throw new Error("需要已构建的原生缓存验证入口");
  const child = spawn(
    binary,
    [
      "collaboration::cache_adoption::tests::native_cache_recovery_ports",
      "--exact",
      "--ignored",
      "--nocapture",
      "--test-threads=1",
    ],
    {
      env: {
        ...process.env,
        TAU_CACHE_RECOVERY_DIRECTORY: directory,
        TAU_CACHE_RECOVERY_MAIN: join(directory, "main.db"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  let sequence = 0,
    errorOutput = "";
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  child.stderr.on("data", value => {
    errorOutput += String(value);
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
    child.once("exit", (code, signal) => {
      for (const request of pending.values())
        request.reject(new Error(`native cache stopped (${code ?? signal}): ${errorOutput}`));
      pending.clear();
      resolve({ code, signal });
    })
  );
  child.stdin.on("error", error => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  });
  child.once("error", error => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    const marker = "TAU_CACHE_RESULT:",
      offset = line.indexOf(marker);
    if (offset < 0) return;
    const value = JSON.parse(line.slice(offset + marker.length)) as {
      id: number;
      ok: unknown;
      error?: string;
    };
    const request = pending.get(value.id);
    if (!request) return;
    pending.delete(value.id);
    if (value.error) request.reject(new Error(value.error));
    else request.resolve(value.ok);
  });
  return {
    async request<T>(input: Record<string, unknown>): Promise<T> {
      const request = ++sequence;
      return new Promise((resolve, reject) => {
        pending.set(request, { resolve: value => resolve(value as T), reject });
        child.stdin.write(JSON.stringify({ ...input, request }) + "\n");
      });
    },
    async close() {
      if (!child.stdin.destroyed && child.exitCode === null && child.signalCode === null)
        child.stdin.end(JSON.stringify({ action: "stop" }) + "\n");
      await closed;
      lines.close();
    },
    closed,
  };
}
