import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock("electron-log", () => ({ default: { warn: vi.fn() } }));
import { broadcastDatabaseChange } from "../database-notifications";
import { onReplicaTablesChanged } from "../replica-derived-events";
afterEach(() => vi.useRealTimers());

it("本地文件与资料变更合并地址，丢失文件身份时不会漏掉恢复", async () => {
  vi.useFakeTimers();
  const applied: (number[] | undefined)[] = [];
  const id = "a".repeat(64);
  const stop = onReplicaTablesChanged(
    ["vibe_learning_resources", "resource_local_files"],
    (_name, _tables, ids) => {
      applied.push(ids && [...ids]);
    },
    0,
    table => (table === "vibe_learning_resources" ? "id" : undefined),
    (_name, hash) => (hash === id ? [7] : [])
  );
  const file = (hash?: string) =>
    broadcastDatabaseChange(
      "database:replica-committed",
      "alpha.db",
      { tables: ["resource_local_files"] },
      hash
    );
  try {
    file(id);
    broadcastDatabaseChange("database:replica-committed", "alpha.db", {
      tables: ["vibe_learning_resources"],
      updates: [
        { table: "vibe_learning_resources", key: "id", ids: [8], columns: ["markdown_resource"] },
      ],
    });
    await vi.advanceTimersByTimeAsync(1);
    file();
    file(id);
    await vi.advanceTimersByTimeAsync(1);
    expect(applied).toEqual([[7, 8], undefined]);
  } finally {
    stop();
  }
});

it("同批精确地址合并，混入无地址通知或重置时恢复全量核对", async () => {
  vi.useFakeTimers();
  const applied: (number[] | undefined)[] = [];
  const stop = onReplicaTablesChanged(["contents", "project"], (_name, _tables, ids) => {
    applied.push(ids && [...ids]);
  });
  const notify = (id: number, reset = false) =>
    broadcastDatabaseChange("database:replica-committed", "alpha.db", {
      tables: ["contents"],
      updates: [{ table: "contents", key: "id", ids: [id], columns: ["content"] }],
      reset,
    });
  try {
    notify(1);
    notify(2);
    await vi.advanceTimersByTimeAsync(250);
    notify(3);
    broadcastDatabaseChange("database:replica-committed", "alpha.db", { tables: ["contents"] });
    notify(4);
    await vi.advanceTimersByTimeAsync(250);
    notify(5, true);
    await vi.advanceTimersByTimeAsync(250);
    expect(applied).toEqual([[1, 2], undefined, undefined]);
  } finally {
    stop();
  }
});

it("白板只合并同一投影的受影响文档，重置或漏掉一批地址时刷新全部", async () => {
  vi.useFakeTimers();
  const refresh: (string[] | undefined)[] = [];
  const stop = onReplicaTablesChanged(
    ["whiteboard_documents", "whiteboard_document_pages"],
    (_name, _tables, _ids, documents) => {
      refresh.push(documents && [...documents]);
    },
    0,
    "whiteboard_documents"
  );
  const first = "a".repeat(16),
    second = "b".repeat(16);
  const change = (keys?: string[], reset = false) =>
    broadcastDatabaseChange("database:replica-committed", "library", {
      tables: ["whiteboard_document_pages"],
      reset,
      documentKeys: keys && { whiteboard_documents: keys },
    });
  try {
    change([first]);
    change([second, first]);
    await vi.runAllTimersAsync();
    change([first]);
    change();
    change([second]);
    await vi.runAllTimersAsync();
    change([first], true);
    await vi.runAllTimersAsync();
    expect(refresh).toEqual([[first, second], undefined, undefined]);
  } finally {
    stop();
  }
});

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
