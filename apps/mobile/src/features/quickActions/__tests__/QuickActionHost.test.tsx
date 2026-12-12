import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  createPageSchema,
  definePage,
  getNavigator,
  paramOptional,
  paramNumber,
  paramBoolean,
  registerPageDefinition,
  RouterProvider,
} from "../../../router";
import { clearPageDefinitionsForTest } from "../../../router/registry";
import { clearPageMetasForTest, registerPageMeta } from "../../../router/core/pageMeta";
import { setActiveDatabase } from "../../../services/database-runtime";
import type { QuickActionPayload } from "../../../types";
import { QuickActionHost } from "../QuickActionHost";

const transport = vi.hoisted(() => ({ takeQuickAction: vi.fn(), flashcardListDecks: vi.fn() }));
const app = vi.hoisted(() => ({ bootstrap: { databases: { activeDatabase: "notes.db" } } }));
vi.mock("../../../services/tauri", () => transport);
vi.mock("../../../app/AppContext", () => ({ useAppContext: () => app }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));
const schema = createPageSchema({
  requestId: paramOptional(paramNumber()),
  voice: paramOptional(paramBoolean()),
  openCreate: paramOptional(paramBoolean()),
  deckId: paramOptional(paramNumber()),
});
let queue: QuickActionPayload[];
let root: Root;
const render = () =>
  root.render(
    <RouterProvider rootKey="home">
      <QuickActionHost />
    </RouterProvider>
  );
beforeEach(() => {
  vi.resetAllMocks();
  queue = [];
  transport.takeQuickAction.mockImplementation(async () => queue.shift() ?? null);
  transport.flashcardListDecks.mockResolvedValue([]);
  app.bootstrap.databases.activeDatabase = "notes.db";
  setActiveDatabase("notes.db");
  window.history.replaceState(null, "", "/");
  clearPageDefinitionsForTest();
  clearPageMetasForTest();
  for (const key of ["home", "todo", "quickCapture", "flashcardReview", "flashcardHome"]) {
    const definition = definePage({
      key,
      layer: key === "quickCapture" ? "overlay" : "screen",
      match: "single",
      params: schema.schema,
      component: () => null,
    });
    registerPageMeta(definition.meta);
    registerPageDefinition(definition);
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

it("建库后一次消费完超过四条的队列，每次复用页面都携带新请求", async () => {
  queue = Array.from({ length: 8 }, (_, index) => ({ action: index % 2 ? "voice" : "todo" }));
  await act(async () => render());
  await vi.waitFor(() => expect(queue).toHaveLength(0));
  expect(getNavigator().getTopOverlay()?.params).toMatchObject({ voice: true, requestId: 8 });
  expect(getNavigator().getActiveScreen()?.params).toMatchObject({
    openCreate: true,
    requestId: 7,
  });
});

it("取空结果期间到达的新通知会继续消费", async () => {
  let complete!: (value: null) => void;
  transport.takeQuickAction.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        complete = resolve;
      })
  );
  await act(async () => render());
  queue.push({ action: "todo" });
  await act(async () => {
    window.dispatchEvent(new Event("tau:quick-action"));
    complete(null);
  });
  await vi.waitFor(() => expect(getNavigator().getActiveScreen()?.key).toBe("todo"));
});

it("切库期间保留已取出的动作，用新库的排期重新解析", async () => {
  let complete!: (value: unknown[]) => void;
  queue.push({ action: "flashcard" });
  transport.flashcardListDecks.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        complete = resolve;
      })
  );
  transport.flashcardListDecks.mockResolvedValue([{ id: 22, stats: { dueCards: 3 } }]);
  await act(async () => render());
  await act(async () => {
    app.bootstrap.databases.activeDatabase = "other.db";
    setActiveDatabase("other.db");
    render();
  });
  await act(async () => complete([{ id: 11, stats: { dueCards: 4 } }]));
  await vi.waitFor(() => expect(getNavigator().getActiveScreen()?.params.deckId).toBe(22));
});

it("排期查询失败时保留动作，下次系统通知可重试", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  queue.push({ action: "flashcard", targetId: "4" });
  transport.flashcardListDecks.mockRejectedValueOnce(new Error("database busy"));
  await act(async () => render());
  expect(getNavigator().getActiveScreen()?.key).toBe("home");
  transport.flashcardListDecks.mockResolvedValue([{ id: 4, stats: { dueCards: 1 } }]);
  await act(async () => window.dispatchEvent(new Event("tau:quick-action")));
  await vi.waitFor(() => expect(getNavigator().getActiveScreen()?.params.deckId).toBe(4));
  warning.mockRestore();
});
