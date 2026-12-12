import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { replaceLocalLibrary, setActiveDatabase } from "../../../services/database-runtime";
import { assertContentWriteContext } from "../../../services/content-write-context";
import { usePomodoroBindStore } from "../bindStore";

beforeEach(() => {
  setActiveDatabase("focus.db");
  usePomodoroBindStore.getState().clearStaged();
  invoke.mockReset().mockResolvedValue("generation");
});
afterEach(() => usePomodoroBindStore.getState().clearStaged());

it("同名整库替换使暂存目标失效", async () => {
  await usePomodoroBindStore
    .getState()
    .setStaged("focus.db", { target: { kind: "todo", todoId: 7 }, title: "原任务" });
  const context = usePomodoroBindStore.getState().staged!.context;
  await replaceLocalLibrary("focus.db", async () => undefined);
  expect(() => assertContentWriteContext(context)).toThrow(/DATABASE_REPLACED/);
});

it("清除目标后迟到的代际查询不能重新绑定", async () => {
  let finish!: (value: string) => void;
  invoke.mockReturnValue(
    new Promise<string>(resolve => {
      finish = resolve;
    })
  );
  const pending = usePomodoroBindStore
    .getState()
    .setStaged("focus.db", { target: { kind: "todo", todoId: 7 }, title: "任务" });
  usePomodoroBindStore.getState().clearStaged();
  finish("generation");
  await pending;
  expect(usePomodoroBindStore.getState().staged).toBeNull();
});

it("代际查询期间换库时拒绝暂存旧目标", async () => {
  let finish!: (value: string) => void;
  invoke.mockReturnValue(
    new Promise<string>(resolve => {
      finish = resolve;
    })
  );
  const pending = usePomodoroBindStore
    .getState()
    .setStaged("focus.db", { target: { kind: "todo", todoId: 7 }, title: "任务" });
  setActiveDatabase("other.db");
  finish("generation");
  await expect(pending).rejects.toThrow(/DATABASE_REPLACED/);
  expect(usePomodoroBindStore.getState().staged).toBeNull();
});
