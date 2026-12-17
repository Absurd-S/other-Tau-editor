import { expect, it } from "vitest";
import { suggestionDiff } from "../model";

it("同时修改链接目标和文字时审阅差异仍能还原两个地址", () => {
  const link = (text: string, url: string) => ({
    collabId: "p",
    type: "paragraph",
    children: [{ type: "link", url, children: [{ text }] }],
  });
  const { prefix, removed, added, suffix } = suggestionDiff({
    edit: {
      kind: "blocks",
      id: "edit",
      left: null,
      right: null,
      expected: [link("原", "https://old.example")],
      nodes: [link("新", "https://new.example")],
    },
    beforeText: ':::tau {"type":"paragraph"}\n[原](https://old.example)\n:::',
    afterText: ':::tau {"type":"paragraph"}\n[新](https://new.example)\n:::',
  });
  expect(prefix + removed + suffix).toContain("https://old.example");
  expect(prefix + added + suffix).toContain("https://new.example");
});

it("相邻文字移入加粗范围时，不能只显示尾字替换", () => {
  const block = (bold: string, plain: string) => ({
    type: "paragraph",
    collabId: "p",
    children: [{ text: bold, bold: true }, { text: plain }],
  });
  const { prefix, added, suffix } = suggestionDiff({
    edit: {
      kind: "blocks",
      id: "edit",
      left: null,
      right: null,
      expected: [block("甲", "乙丙")],
      nodes: [block("甲乙", "丁")],
    },
    beforeText: ':::tau {"type":"paragraph"}\n**甲**乙丙\n:::',
    afterText: ':::tau {"type":"paragraph"}\n**甲乙**丁\n:::',
  });
  expect(prefix + added + suffix).toContain("**甲乙**");
});
