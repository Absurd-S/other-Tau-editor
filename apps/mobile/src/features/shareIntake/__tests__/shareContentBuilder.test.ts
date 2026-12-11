import { describe, expect, it } from "vitest";
import { isDateOnlyTimestamp } from "@tau/shared/reminders";
import {
  availableDestinationsFor,
  buildDefaultTodoTitle,
  buildShareSlateContent,
  buildTodoDescription,
  buildTodoDueTimestamp,
  classifyShareBatch,
  initialShareNote,
} from "../shareContentBuilder";
import {
  setPendingAiShareImages,
  getPendingAiShareImages,
  clearPendingAiShareImages,
} from "../shareAiHandoff";
import type { IncomingShareBatch } from "../../../types";

function makeBatch(partial: Partial<IncomingShareBatch>): IncomingShareBatch {
  return {
    batchId: "batch-1",
    attachments: [],
    truncatedCount: 0,
    failedCount: 0,
    ...partial,
  };
}

describe("shareContentBuilder", () => {
  it("按负载类型准确分流内容类别与可选去向", () => {
    expect(classifyShareBatch(makeBatch({ text: "摘录一段话" }))).toBe("text");
    expect(availableDestinationsFor("text")).toEqual(["card", "diary", "todo", "article"]);

    expect(classifyShareBatch(makeBatch({ url: "https://example.com/a" }))).toBe("url");
    expect(availableDestinationsFor("url")).toEqual(["card", "diary", "todo"]);

    const imgBatch = makeBatch({
      attachments: [
        {
          id: "a1",
          fileName: "a.jpg",
          mimeType: "image/jpeg",
          size: 100,
          kind: "image",
          oversized: false,
        },
      ],
    });
    expect(classifyShareBatch(imgBatch)).toBe("images");
    expect(availableDestinationsFor("images")).toEqual(["card", "diary"]);

    const mixedBatch = makeBatch({
      attachments: [
        ...imgBatch.attachments,
        {
          id: "a2",
          fileName: "spec.pdf",
          mimeType: "application/pdf",
          size: 2048,
          kind: "file",
          oversized: false,
        },
      ],
    });
    expect(classifyShareBatch(mixedBatch)).toBe("files");
    expect(availableDestinationsFor("files")).toEqual(["card", "diary"]);
  });

  it("将网页链接、图片与通用附件组装为编辑器可识别的 Slate 契约节点", () => {
    let seq = 0;
    const nodes = buildShareSlateContent({
      url: "https://engineering.example.com/wal",
      urlTitle: "SQLite WAL 实践",
      note: "重点看第 3 节\n补一条批注",
      committedBlocks: [
        {
          kind: "image",
          attachment: {
            url: "~/.editor/resources/pic.jpg",
            fileName: "board.jpg",
            fileSize: 12000,
            mimeType: "image/jpeg",
            isLocal: true,
          },
        },
        {
          kind: "file",
          attachment: {
            url: "~/.editor/resources/plan.pdf",
            fileName: "plan.pdf",
            fileSize: 51200,
            mimeType: "application/pdf",
            isLocal: true,
          },
        },
      ],
      idFactory: () => `id-${++seq}`,
    });

    expect(nodes).toEqual([
      {
        type: "paragraph",
        children: [
          {
            type: "link",
            url: "https://engineering.example.com/wal",
            children: [{ type: "formatted", text: "SQLite WAL 实践" }],
          },
        ],
      },
      {
        type: "image",
        uuid: "id-1",
        url: "~/.editor/resources/pic.jpg",
        alt: "board.jpg",
        children: [{ type: "formatted", text: "" }],
      },
      {
        type: "file-attachment",
        uuid: "id-2",
        filePath: "~/.editor/resources/plan.pdf",
        fileName: "plan.pdf",
        isLocal: true,
        fileSize: 51200,
        fileType: "application/pdf",
        children: [{ type: "formatted", text: "" }],
      },
      {
        type: "paragraph",
        children: [{ type: "formatted", text: "重点看第 3 节" }],
      },
      {
        type: "paragraph",
        children: [{ type: "formatted", text: "补一条批注" }],
      },
    ]);
  });

  it("为待办生成日期型零点时间戳与稍后阅读标题/备注", () => {
    const fixedNow = new Date(2026, 11, 11, 15, 30, 0);
    const today = buildTodoDueTimestamp("today", fixedNow);
    const tomorrow = buildTodoDueTimestamp("tomorrow", fixedNow);

    expect(buildTodoDueTimestamp("none", fixedNow)).toBeNull();
    expect(today).not.toBeNull();
    expect(tomorrow).not.toBeNull();
    expect(isDateOnlyTimestamp(today as number)).toBe(true);
    expect(isDateOnlyTimestamp(tomorrow as number)).toBe(true);
    expect((tomorrow as number) - (today as number)).toBe(24 * 60 * 60 * 1000);

    const urlBatch = makeBatch({
      url: "https://example.com/guide",
      subject: "移动端同步指南",
    });
    const title = buildDefaultTodoTitle(urlBatch, label => `稍后阅读：${label}`, "处理外部分享");
    expect(title).toBe("稍后阅读：移动端同步指南");
    expect(
      buildTodoDescription({
        url: urlBatch.url,
        urlTitle: urlBatch.subject,
        note: "周末精读",
        todoTitle: title,
      })
    ).toBe("https://example.com/guide\n\n周末精读");
  });

  it("附件说明与标题相同只保留一份，不同则完整保留", () => {
    expect(initialShareNote(makeBatch({ subject: "旅行记录", text: "旅行记录" }))).toBe("旅行记录");
    expect(initialShareNote(makeBatch({ subject: "旅行记录", text: "在山顶拍的" }))).toBe(
      "旅行记录\n在山顶拍的"
    );
    expect(initialShareNote(makeBatch({ subject: "旅行记录" }))).toBe("旅行记录");
    expect(
      initialShareNote(makeBatch({ subject: "标题", text: "额外正文", url: "https://example.com" }))
    ).toBe("额外正文");
  });

  it("AI 图片在确认接收前可以重试，确认后清理", () => {
    setPendingAiShareImages("s1", ["data:image/jpeg;base64,AAA"]);
    expect(getPendingAiShareImages("s1")).toEqual(["data:image/jpeg;base64,AAA"]);
    expect(getPendingAiShareImages("s1")).toEqual(["data:image/jpeg;base64,AAA"]);
    clearPendingAiShareImages("s1");
    expect(getPendingAiShareImages("s1")).toEqual([]);
  });
});
