import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock("electron-log", () => ({ default: { warn: vi.fn() } }));
import { broadcastDatabaseChange } from "../database-notifications";
import { onReplicaTablesChanged } from "../replica-derived-events";
afterEach(() => vi.useRealTimers());

it("无关表不调度，连续提交合并源表，执行期间的新提交结束后再补追", async () => {
  vi.useFakeTimers();
  const applied: Array<{ name: string; tables: string[] }> = [];
  let finish: (() => void) | undefined;
  const stop = onReplicaTablesChanged(["cards", "contents"], async (name, tables) => {
    applied.push({ name, tables: [...tables].sort() });
    if (applied.length === 1)
      await new Promise<void>(resolve => {
        finish = resolve;
      });
  });
  const notice = (tables: string[]) =>
    broadcastDatabaseChange("database:replica-committed", "alpha.db", { tables });
  try {
    notice(["todo_item", "plugin_kv"]);
    broadcastDatabaseChange("database:replica-committed", "alpha.db", {
      tables: ["cards"],
      origin: "local",
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(applied).toEqual([]);
    notice(["cards"]);
    notice(["contents", "plugin_kv"]);
    await vi.advanceTimersByTimeAsync(201);
    expect(applied).toEqual([{ name: "alpha.db", tables: ["cards", "contents"] }]);
    notice(["contents"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(applied).toHaveLength(1);
    finish?.();
    await vi.advanceTimersByTimeAsync(201);
    expect(applied).toEqual([
      { name: "alpha.db", tables: ["cards", "contents"] },
      { name: "alpha.db", tables: ["contents"] },
    ]);
    notice(["cards"]);
    stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(applied).toHaveLength(2);
  } finally {
    stop();
  }
});
