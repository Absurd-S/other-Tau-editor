import { expect, it } from "vitest";
import { buildTagTree, flattenTagTree } from "../tagTone";

it("标签树保留后端路径身份，包含井号与空路径段时仍能原样筛选", () => {
  const paths = [
    "工作",
    "工作/",
    "工作//架构",
    "/工作",
    "/工作/架构",
    "#工作",
    "#工作/架构",
    "100%_\\",
    "100%_\\/子项",
    "/",
  ];
  const items = paths.map(tag => ({ tag, count: 1 }));
  const nodes = flattenTagTree(buildTagTree(items));
  expect(new Set(nodes.map(node => node.path))).toEqual(new Set(paths));
  for (const item of items) {
    expect(nodes.find(node => node.path === item.tag)?.count).toBe(item.count);
  }
});
