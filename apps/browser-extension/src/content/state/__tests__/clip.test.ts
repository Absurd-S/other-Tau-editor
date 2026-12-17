import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClipStartResult, ClipTargetsResult } from "@tau/shared/browser-companion";
import { PageClip, type ClipSubmitOptions } from "../clip";
import { getState, initialClip, setState } from "../store";
import type { BackgroundBridge } from "../../bridge";

vi.mock("../../../shared/chrome-storage", () => ({ storageGet: async () => undefined }));
vi.mock("../../clip.i18n", () => ({ clipTranslator: { t: (key: string) => key } }));
const targets: ClipTargetsResult = {
  contextId: "scope",
  tasks: [],
  hasLlmModel: false,
  projects: [],
  notebooks: [],
  articleTags: [],
  cardTags: [],
  archives: [],
};
const options: ClipSubmitOptions = {
  title: "Page",
  target: "card",
  engine: "llm",
  translateToChinese: false,
  syncNotes: false,
  downloadImages: false,
};
beforeEach(() => {
  document.body.innerHTML = "<article><p>正文</p></article>";
  setState({ status: { state: "ready" }, clip: initialClip(), annotations: [], toast: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// 普通 HTTP 网页没有 randomUUID 和异步剪贴板，曾导致两个按钮点击后都没有反馈。
it("HTTP 页面连续剪藏到项目时，完成事件只结束对应的任务", async () => {
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const page = new PageClip({
    rpc: async (_method: string, { taskId }: { taskId: string }) => ({ status: "running", taskId }),
  } as unknown as BackgroundBridge);
  const url = "http://page.test/a";
  page.setPage(url);
  setState({ clip: { ...initialClip(), targets } });
  const project = { ...options, target: "project" as const, projectId: 7 };
  const first = await page.submit(project);
  if (first?.status !== "running") throw new Error("首个剪藏任务未启动");
  const archive = {
    target: "project" as const,
    entityId: 1,
    title: "",
    createdAt: 1,
    updatedAt: 1,
  };
  page.onEvent({ taskId: first.taskId, url, type: "done", archive });
  await page.submit(project);
  page.onEvent({ taskId: first.taskId, url, type: "done", archive });
  expect(getState().clip.running?.taskId).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
  expect(getState().clip.running?.taskId).not.toBe(first.taskId);
});

it("缺少异步剪贴板时仍能复制包含正文和来源的 Markdown", async ({ onTestFinished }) => {
  vi.stubGlobal("navigator", { clipboard: undefined });
  const page = new PageClip({} as BackgroundBridge);
  let copied = "";
  document.execCommand = command => {
    if (command !== "copy") return false;
    // jsdom 的 select() 只设置选区，不改变焦点。
    const field = document.querySelector("textarea");
    copied = field
      ? field.value.slice(field.selectionStart, field.selectionEnd)
      : (document.getSelection()?.toString() ?? "");
    return true;
  };
  onTestFinished(() => {
    Reflect.deleteProperty(document, "execCommand");
  });
  await page.copyMarkdown("success");
  expect(copied).toContain("正文");
  expect(copied).toContain(document.location.href);
});

it("浏览器拒绝写入剪贴板时给出失败反馈", async () => {
  vi.stubGlobal("navigator", {
    clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
  });
  const page = new PageClip({} as BackgroundBridge);
  await page.copyMarkdown("success");
  expect(getState().toast?.message).toMatch(/\S/);
  expect(getState().toast?.message).not.toBe("success");
});

it("受理前拒绝重复保存，先到的完成事件不能被迟到的受理响应复活", async () => {
  let resolve!: (result: ClipStartResult) => void;
  let taskId = "";
  const rpc = vi.fn((_method, params) => {
    taskId = params.taskId;
    return new Promise<ClipStartResult>(done => {
      resolve = done;
    });
  });
  const page = new PageClip({ rpc } as unknown as BackgroundBridge);
  page.setPage("https://page.test/a");
  setState({ clip: { ...initialClip(), targets } });
  const saving = page.submit(options);
  expect(await page.submit(options)).toBeNull();
  const archive = { target: "card" as const, entityId: 1, title: "", createdAt: 1, updatedAt: 1 };
  page.onEvent({ taskId, url: "https://page.test/a", type: "done", archive });
  resolve({ status: "running", taskId });
  await saving;
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(getState().clip.running).toBeNull();
  expect(getState().clip.lastArchive?.entityId).toBe(1);
  expect(getState().clip.submitting).toBe(false);
});

it("切页后的旧响应和其他任务的事件不能覆盖新页", async () => {
  let resolve!: (result: ClipStartResult) => void;
  const page = new PageClip({
    rpc: () =>
      new Promise<ClipStartResult>(done => {
        resolve = done;
      }),
  } as unknown as BackgroundBridge);
  page.setPage("https://page.test/a");
  setState({ clip: { ...initialClip(), targets } });
  const saving = page.submit(options);
  page.setPage("https://page.test/b");
  resolve({ status: "running", taskId: "old" });
  await saving;
  page.onEvent({
    taskId: "unknown",
    url: "https://page.test/b",
    type: "error",
    error: "old error",
  });
  expect(getState().clip.running).toBeNull();
  expect(getState().clip.error).toBeNull();
});

it("受理期间目标快照换库，旧库完成事件和响应不能污染新库状态", async () => {
  let finish!: (result: ClipStartResult) => void;
  let requestId = "";
  const page = new PageClip({
    rpc: (method: string, payload: { taskId?: string }) => {
      if (method === "clip.targets")
        return Promise.resolve({ ...targets, contextId: "new-library" });
      requestId = payload.taskId ?? "";
      return new Promise<ClipStartResult>(resolve => {
        finish = resolve;
      });
    },
  } as unknown as BackgroundBridge);
  page.setPage("https://page.test/a");
  setState({ clip: { ...initialClip(), targets } });
  const saving = page.submit(options);
  await page.loadTargets();
  page.onEvent({
    taskId: requestId,
    url: "https://page.test/a",
    type: "done",
    archive: { target: "card", entityId: 999, title: "old", createdAt: 1, updatedAt: 1 },
  });
  finish({ status: "running", taskId: requestId });
  await saving;
  expect(getState().clip.targets?.contextId).toBe("new-library");
  expect(getState().clip.targets?.archives).toEqual([]);
  expect(getState().clip.lastArchive).toBeNull();
  expect(getState().clip.running).toBeNull();
  expect(getState().clip.submitting).toBe(false);
});
