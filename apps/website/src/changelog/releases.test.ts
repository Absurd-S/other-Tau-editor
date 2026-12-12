import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  collectReleaseNotes,
  demoteHeadings,
  filterReleaseNotes,
  parseReleaseHash,
  searchAllReleases,
} from "./releases.ts";

describe("更新日志数据", () => {
  it("按版本号从新到旧排列，跳过 README 与空文件", () => {
    const notes = collectReleaseNotes({
      "/notes/0.9.0.md": "## 修复\n\n- a",
      "/notes/0.10.0.md": "- b",
      "/notes/0.10.2.md": "  \n",
      "/notes/README.md": "# 说明",
      "/notes/0.2.13.md": "- c",
    });
    expect(notes.map(note => note.version)).toEqual(["0.10.0", "0.9.0", "0.2.13"]);
    expect(notes[1]?.markdown).toBe("### 修复\n\n- a");
  });

  it("提取小节分类、要点摘要与无标题纯段落兜底", () => {
    const notes = collectReleaseNotes({
      "/notes/0.76.0.md": [
        "## 新功能",
        "",
        "- **统一电子书库**：支持 EPUB 与 TXT",
        "  - 子条目不计入顶层小节条数",
        "- **闪卡升级**：新增自定义学习",
        "",
        "## 修复",
        "",
        "- 修复导出 PDF 异常，支持 <kbd>⌘P</kbd>。",
        "",
        "## 面向插件作者",
        "",
        "- **拖拽预览契约**：新增 `preview` 回调。",
      ].join("\n"),
      "/notes/0.75.1.md": "## 修复\n\n- 修复 Whisper 显卡加速兼容问题。",
      "/notes/0.2.13.md": "这个版本是一次小的维护更新，没有面向你的功能变化。",
    });

    expect(notes[0]?.hasFeatures).toBe(true);
    expect(notes[0]?.sections).toEqual([
      { kind: "feat", title: "新功能", count: 2 },
      { kind: "fix", title: "修复", count: 1 },
      { kind: "plugin", title: "面向插件作者", count: 1 },
    ]);
    expect(notes[0]?.featureHighlights).toEqual(["统一电子书库", "闪卡升级"]);

    expect(notes[1]?.hasFeatures).toBe(false);
    expect(notes[1]?.highlights[0]).toBe("修复 Whisper 显卡加速兼容问题");

    expect(notes[2]?.sections).toEqual([]);
    expect(notes[2]?.highlights[0]).toBe("这个版本是一次小的维护更新，没有面向你的功能变化");
  });

  it("标题降一级，代码块内不动", () => {
    expect(demoteHeadings("## 新功能\n### 白板\n```\n## 注释\n```\n#标签")).toBe(
      "### 新功能\n#### 白板\n```\n## 注释\n```\n#标签"
    );
  });

  it("从地址锚点读出端、版本与亮点总览", () => {
    expect(parseReleaseHash("")).toEqual({ platform: "desktop" });
    expect(parseReleaseHash("#mobile")).toEqual({ platform: "mobile", version: undefined });
    expect(parseReleaseHash("#desktop-0.60.0")).toEqual({ platform: "desktop", version: "0.60.0" });
    expect(parseReleaseHash("#mobile-overview")).toEqual({ platform: "mobile", overview: true });
    expect(parseReleaseHash("#other")).toEqual({ platform: "desktop" });
  });

  it("支持按版本号前缀、多关键词与仅看新功能筛选及跨端搜索", () => {
    const desktop = collectReleaseNotes({
      "/notes/0.76.0.md": "## 新功能\n\n- **统一电子书库**：支持 EPUB 阅读与标注。",
      "/notes/0.75.1.md": "## 修复\n\n- 修复白板缩放异常。",
    });
    const mobile = collectReleaseNotes({
      "/notes/0.11.0.md": "## 新功能\n\n- **同步电子书**：兼容电脑端电子书资料库。",
    });

    expect(filterReleaseNotes(desktop, "", true).map(note => note.version)).toEqual(["0.76.0"]);
    expect(filterReleaseNotes(desktop, "v0.75", false).map(note => note.version)).toEqual([
      "0.75.1",
    ]);
    expect(filterReleaseNotes(desktop, "电子书 EPUB", false).map(note => note.version)).toEqual([
      "0.76.0",
    ]);

    const hits = searchAllReleases({ desktop, mobile }, "电子书");
    expect(hits.map(hit => `${hit.platform}-${hit.note.version}`)).toEqual([
      "desktop-0.76.0",
      "mobile-0.11.0",
    ]);
    expect(hits[0]?.matchRange).toBeDefined();
  });

  it("两端的发布说明都按版本号命名", () => {
    for (const app of ["desktop", "mobile"]) {
      const dir = fileURLToPath(new URL(`../../../${app}/release-notes/`, import.meta.url));
      const files = readdirSync(dir).filter(name => name.endsWith(".md") && name !== "README.md");
      expect(files.length).toBeGreaterThan(0);
      for (const name of files) expect(name).toMatch(/^\d+\.\d+\.\d+\.md$/);
    }
  });
});
