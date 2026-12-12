import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginDefinition } from "@tau/plugins";
import { mobileContentPlugins } from "../../../app/plugins/content";
import { mobileLocaleSource } from "../../../services/i18n";

const { inventory } = vi.hoisted(() => ({ inventory: vi.fn() }));
vi.mock("../../../services/plugins", () => ({ readMobilePlugins: inventory }));
vi.mock("../../../services/editorKit", () => ({
  getMobileContentKit: () => ({
    extensions: [{ elements: [{ type: "paragraph" }, { type: "test.widget" }] }],
  }),
}));
vi.mock("../../../services/tauri", () => ({}));

import { buildPublicShareEditorContext } from "../publicShare";
import { contentExportTranslator } from "../i18n";

const plugin = {
  id: "test.plugin",
  name: "Widget",
  version: "1.0.0",
  apiVersion: 1,
  create: () => ({}),
  editorExtensions: [
    {
      id: "test.plugin",
      elements: [{ type: "test.widget", resources: [{ path: "url", kind: "image" }] }],
    },
  ],
} as unknown as PluginDefinition;

beforeEach(() => {
  inventory.mockReset();
  mobileContentPlugins.install([plugin]);
});
afterEach(() => {
  mobileContentPlugins.install([]);
  mobileLocaleSource.setLocale("zh-CN");
});

it("加载的插件节点连同产物摘要交给原生快照而不会误标成内置节点", async () => {
  inventory.mockResolvedValue({
    packages: [
      {
        id: plugin.id,
        enabled: true,
        artifact: {
          kind: "plugin",
          manifest: {
            version: plugin.version,
            main: "main.js",
            styles: "styles.css",
            integrity: { "main.js": "main-digest", "styles.css": "style-digest" },
          },
        },
      },
    ],
  });
  const context = await buildPublicShareEditorContext();
  expect(context.plugins).toEqual([
    {
      id: plugin.id,
      version: plugin.version,
      mainHash: "main-digest",
      stylesHash: "style-digest",
      nodeTypes: ["test.widget"],
    },
  ]);
  expect(context.builtinTypes).toEqual(["paragraph"]);
  expect(context.declarations?.["test.widget"]).toEqual([{ path: "url", kind: "image" }]);
});

it("插件在上下文采集期间切换版本时拒绝混用节点与产物", async () => {
  inventory.mockResolvedValue({
    packages: [
      {
        id: plugin.id,
        enabled: true,
        artifact: { kind: "plugin", manifest: { version: "2.0.0" } },
      },
    ],
  });
  await expect(buildPublicShareEditorContext()).rejects.toThrow();
});

it("三语公开分享动态字段均使用运行时插值", () => {
  for (const locale of ["zh-CN", "zh-TW", "en-US"]) {
    mobileLocaleSource.setLocale(locale);
    const badge = contentExportTranslator.t("badge.live", { rev: 123 });
    const quota = contentExportTranslator.t("public.quotaLabel", { used: "1 MB", quota: "10 MB" });
    expect(badge).toContain("123");
    expect(quota).toContain("1 MB");
    expect(quota).toContain("10 MB");
    expect(`${badge}${quota}`).not.toMatch(/\{\w+\}/);
  }
});
