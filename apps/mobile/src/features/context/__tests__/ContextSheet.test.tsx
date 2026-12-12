import { mobileLocaleSource } from "../../../services/i18n";
// 脉络面板：插件内容按持久类型名展示，并由统一宿主入口打开。

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EntityContext } from "../types";

const push = vi.fn();
const pluginOpen = vi.hoisted(() => vi.fn(async () => undefined));
const openUrlMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openUrlMock }));
vi.mock("../../../services/pluginEntities", () => ({ openMobilePluginEntity: pluginOpen }));
vi.mock("../../../router", () => ({ useNavigator: () => ({ push }) }));

import { ContextSheet } from "../ContextSheet";

const entity = (kind: "card" | "plugin-entity", id: number, title: string, kindLabel?: string) => ({
  kind,
  id,
  contentId: 0,
  title,
  meta: "",
  diary: null,
  kindLabel: kindLabel ?? null,
});

const context: EntityContext = {
  selfEntity: entity("card", 1, "自身"),
  selfContentIds: [10],
  links: [],
  projections: [],
  backlinks: [{ source: entity("plugin-entity", 8, "周记", "周记"), snippets: [] }],
  backlinkTotal: 1,
  pluginLinks: [entity("plugin-entity", 7, "渲染为什么卡", "问题")],
  sources: [],
  derived: [],
  notebookProjections: [],
  usages: [],
  aiMeta: null,
  inlineSources: [],
};

let root: Root | null = null;
beforeEach(() => {
  mobileLocaleSource.setLocale("zh-CN");
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  mobileLocaleSource.setLocale("zh-CN");
  document.body.innerHTML = "";
});

describe("ContextSheet", () => {
  it("被关联：保留插件声明的类型名，点击走统一宿主入口", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<ContextSheet open context={context} onClose={() => {}} />));
    const text = document.body.textContent ?? "";
    expect(text).toContain("脉络 · 2");
    expect(text).toContain("被关联 · 1");
    expect(text).toContain("问题渲染为什么卡");
    const buttons = [...document.querySelectorAll("button")].map(button => button.textContent);
    expect(buttons.some(label => label?.includes("渲染为什么卡"))).toBe(true);
    expect(buttons.some(label => label?.includes("周记"))).toBe(true);
    const button = [...document.querySelectorAll("button")].find(button =>
      button.textContent?.includes("渲染为什么卡")
    );
    const original = JSON.stringify(context);
    for (const locale of ["zh-TW", "en-US"] as const) {
      await act(async () => mobileLocaleSource.setLocale(locale));
      expect([...document.querySelectorAll("button")]).toContain(button);
      expect(button?.textContent).toContain("问题");
      expect(button?.textContent).toContain("渲染为什么卡");
      expect(JSON.stringify(context)).toBe(original);
      expect(pluginOpen).not.toHaveBeenCalled();
    }
    await act(async () => button?.click());
    expect(pluginOpen).toHaveBeenCalledWith(7, {
      expectedContentId: 0,
      expectedCreatedAt: undefined,
    });
  });

  it("点击可跳转条目：先关闭浮层再推入目标页", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const calls: string[] = [];
    push.mockImplementation(() => calls.push("push"));
    const linked: EntityContext = {
      ...context,
      links: [{ entity: entity("card", 5, "SIGKILL 与孤儿进程"), inlineOnly: false }],
    };
    await act(async () =>
      root!.render(<ContextSheet open context={linked} onClose={() => calls.push("close")} />)
    );
    const row = [...document.querySelectorAll("button")].find(button =>
      button.textContent?.includes("SIGKILL 与孤儿进程")
    );
    const original = JSON.stringify(linked);
    for (const locale of ["zh-TW", "en-US"] as const) {
      await act(async () => mobileLocaleSource.setLocale(locale));
      expect([...document.querySelectorAll("button")]).toContain(row);
      expect(JSON.stringify(linked)).toBe(original);
      expect(calls).toEqual([]);
    }
    await act(async () => row?.click());
    expect(calls).toEqual(["close", "push"]);
    expect(push).toHaveBeenCalledWith("contentDetail", { cardId: 5 });
  });

  it("跨实体节点可直达闪卡与日程，桌面独占项无按钮，摘录在浮层内原位展开", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const onClose = vi.fn();
    const rich: EntityContext = {
      ...context,
      backlinks: [],
      backlinkTotal: 0,
      pluginLinks: [],
      sources: [
        {
          kind: "excerpt",
          nodeId: "9",
          relation: "derived",
          title: "原句摘要",
          meta: "网页 · 示例文章",
          missing: false,
          excerpt: "完整摘录正文内容",
          url: "https://example.com/article",
        },
        {
          kind: "vl-note",
          nodeId: "4",
          relation: "derived",
          title: "桌面端研究笔记",
          meta: "Notebook · 研究",
          missing: false,
        },
      ],
      derived: [
        {
          kind: "flashcard",
          nodeId: "33",
          relation: "derived",
          title: "什么是间隔重复",
          meta: "闪卡 · 默认卡组",
          missing: false,
          deckId: 7,
        },
      ],
      usages: [
        {
          kind: "calendar-event",
          key: "calendar-event:21",
          title: "评审会议",
          completed: null,
        },
      ],
    };

    await act(async () => root!.render(<ContextSheet open context={rich} onClose={onClose} />));

    // 桌面独占项不生成可点按钮（消除空点死链）
    const desktopButton = [...document.querySelectorAll("button")].find(button =>
      button.textContent?.includes("桌面端研究笔记")
    );
    expect(desktopButton).toBeUndefined();

    // 摘录点击原位展开不关闭浮层
    const excerptToggle = [...document.querySelectorAll("button")].find(button =>
      button.textContent?.includes("原句摘要")
    );
    expect(excerptToggle).toBeDefined();
    expect(excerptToggle?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => excerptToggle?.click());
    expect(onClose).not.toHaveBeenCalled();
    expect(excerptToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.textContent).toContain("完整摘录正文内容");

    // 闪卡直达 flashcardCardEdit
    const flashcardRow = [...document.querySelectorAll("button")].find(button =>
      button.textContent?.includes("什么是间隔重复")
    );
    await act(async () => flashcardRow?.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith("flashcardCardEdit", { deckId: 7, cardId: 33 });

    // 日程直达 calendarEventDetail
    const eventRow = [...document.querySelectorAll("button")].find(button =>
      button.textContent?.includes("评审会议")
    );
    await act(async () => eventRow?.click());
    expect(push).toHaveBeenCalledWith("calendarEventDetail", { eventId: 21 });
  });
});
