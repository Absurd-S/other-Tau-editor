import type { WhiteboardElementContract } from "@tau/db-schema/content-contracts";
import { WHITEBOARD_LIMITS } from "./model-limits";
import type {
  WhiteboardParent,
  WhiteboardPlacement,
  WhiteboardRecoveryReason,
} from "./whiteboard-types";

export interface WhiteboardRouteNode {
  placement: WhiteboardPlacement;
  contract: WhiteboardElementContract;
}
export interface WhiteboardRouting {
  parents: Map<string, WhiteboardParent | null>;
  recovered: Map<string, WhiteboardRecoveryReason>;
  pages: Map<string, string | null>;
  depths: Map<string, number>;
}
export const whiteboardParentKey = (parent: WhiteboardParent): string =>
  `${parent.kind}:${parent.id}`;
export const sameWhiteboardParent = (left: WhiteboardParent, right: WhiteboardParent): boolean =>
  left.kind === right.kind && left.id === right.id;

export function canContainWhiteboardElement(
  parent: WhiteboardElementContract,
  child: WhiteboardElementContract
): boolean {
  return (
    child.structure.canBeContained &&
    (parent.structure.container === "free" ||
      (parent.structure.container === "layout" && child.structure.joins.includes("layout")))
  );
}

/** 只修正投影父图；悬挂、环与并发超深不能成为接收端的隐式写操作。 */
export function projectWhiteboardRouting(
  nodes: ReadonlyMap<string, WhiteboardRouteNode>,
  livePages: ReadonlySet<string>
): WhiteboardRouting {
  const parents = new Map<string, WhiteboardParent | null>();
  const recovered = new Map<string, WhiteboardRecoveryReason>();
  const depths = new Map<string, number>();
  const pages = new Map<string, string | null>();
  const pending: string[] = [];
  for (const [id, node] of nodes) {
    const parent = node.placement.parent;
    const parentNode = parent.kind === "element" ? nodes.get(parent.id) : undefined;
    if (parent.kind === "page" ? !livePages.has(parent.id) : parentNode === undefined) {
      parents.set(id, null);
      recovered.set(id, "parent-unavailable");
    } else if (parentNode && !canContainWhiteboardElement(parentNode.contract, node.contract)) {
      parents.set(id, null);
      recovered.set(id, "containment");
    } else {
      parents.set(id, parent);
      // 只提前结算已连到可见页面且深度合法的路径。乱序、悬挂和环仍统一裁决。
      const parentDepth = parent.kind === "page" ? 0 : depths.get(parent.id);
      if (parentDepth !== undefined && parentDepth < WHITEBOARD_LIMITS.payloadDepth) {
        depths.set(id, parentDepth + 1);
        pages.set(id, parent.kind === "page" ? parent.id : (pages.get(parent.id) ?? null));
        continue;
      }
    }
    pending.push(id);
  }
  for (const id of pending) {
    if (depths.has(id)) continue;
    const path: string[] = [];
    const positions = new Map<string, number>();
    let current: string | null = id;
    while (current !== null && !depths.has(current)) {
      const start = positions.get(current);
      if (start !== undefined) {
        // 与遍历顺序无关地切断环内最小身份。剩余节点后续沿已确定的路径回溯。
        let cut = start;
        for (let index = start + 1; index < path.length; index++)
          if (path[index] < path[cut]) cut = index;
        const root = path[cut];
        parents.set(root, null);
        recovered.set(root, "cycle");
        path.length = cut + 1;
        current = null;
        break;
      }
      positions.set(current, path.length);
      path.push(current);
      const parent: WhiteboardParent | null = parents.get(current) ?? null;
      current = parent?.kind === "element" ? parent.id : null;
    }
    let depth = current === null ? 0 : (depths.get(current) ?? 0);
    let page = current === null ? null : (pages.get(current) ?? null);
    for (let index = path.length - 1; index >= 0; index--) {
      const node = path[index];
      if (++depth > WHITEBOARD_LIMITS.payloadDepth) {
        parents.set(node, null);
        recovered.set(node, "depth");
        depth = 1;
      }
      if (depth === 1) {
        const fallback = nodes.get(node)?.placement.fallbackPageId;
        page = fallback && livePages.has(fallback) ? fallback : null;
      }
      depths.set(node, depth);
      pages.set(node, page);
    }
  }
  return { parents, recovered, pages, depths };
}
