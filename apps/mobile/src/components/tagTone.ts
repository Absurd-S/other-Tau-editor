import type { TagCountItem } from "../types";

export type TagToneIndex = 1 | 2 | 3 | 4 | 5;

export interface TagToneVars {
  index: TagToneIndex;
  color: string;
  soft: string;
}

export interface TagTreeNode {
  path: string;
  name: string;
  depth: number;
  count: number;
  children: TagTreeNode[];
}

export function normalizeTagName(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("#") ? trimmed.slice(1).trim() : trimmed;
}

/** 同一根标签（如「工作」与「工作/架构」）映射到稳定的 5 色主题 token（--tau-tag-1..5）。 */
export function tagToneIndex(tag: string): TagToneIndex {
  const root = normalizeTagName(tag).split("/")[0] || "";
  let hash = 2166136261;
  for (let i = 0; i < root.length; i += 1) {
    hash ^= root.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (((hash >>> 0) % 5) + 1) as TagToneIndex;
}

export function tagToneVars(tag: string): TagToneVars {
  const index = tagToneIndex(tag);
  return {
    index,
    color: `var(--tau-tag-${index})`,
    soft: `var(--tau-tag-${index}-soft)`,
  };
}

function compareTagNodes(a: TagTreeNode, b: TagTreeNode): number {
  return b.count - a.count || a.path.localeCompare(b.path);
}

/** 将后端返回的层级标签计数列表构造成树；同级按条目数降序、名称升序排列。 */
export function buildTagTree(items: readonly TagCountItem[]): TagTreeNode[] {
  const nodeMap = new Map<string, TagTreeNode>();

  const ensureNode = (path: string, count: number): TagTreeNode => {
    const existing = nodeMap.get(path);
    if (existing) {
      if (count > existing.count) existing.count = count;
      return existing;
    }
    const parts = path.split("/");
    const node: TagTreeNode = {
      path,
      name: parts[parts.length - 1] || path,
      depth: Math.max(0, parts.length - 1),
      count,
      children: [],
    };
    nodeMap.set(path, node);
    return node;
  };

  for (const item of items) {
    const path = item.tag;
    if (!path) continue;
    for (let index = 0; index < path.length; index += 1) {
      if (path[index] === "/" && index > 0) ensureNode(path.slice(0, index), 0);
    }
    ensureNode(path, item.count);
  }

  const roots: TagTreeNode[] = [];
  for (const node of nodeMap.values()) {
    const slashIndex = node.path.lastIndexOf("/");
    if (slashIndex <= 0) {
      roots.push(node);
    } else {
      const parentPath = node.path.slice(0, slashIndex);
      const parent = nodeMap.get(parentPath);
      if (parent) {
        parent.children.push(node);
      } else {
        roots.push(node);
      }
    }
  }

  const sortRecursive = (nodes: TagTreeNode[], depth = 0) => {
    nodes.sort(compareTagNodes);
    for (const node of nodes) {
      node.depth = depth;
      if (node.children.length > 0) {
        sortRecursive(node.children, depth + 1);
      }
    }
  };
  sortRecursive(roots);
  return roots;
}

export function flattenTagTree(roots: readonly TagTreeNode[]): TagTreeNode[] {
  const result: TagTreeNode[] = [];
  const visit = (nodes: readonly TagTreeNode[]) => {
    for (const node of nodes) {
      result.push(node);
      if (node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(roots);
  return result;
}
