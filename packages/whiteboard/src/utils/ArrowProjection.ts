import type Board from "../Board";
import type { BoardElement } from "../types/element";
import { projectManualWaypoints } from "./orthogonalWaypoints";

export function projectArrow(
  board: Board,
  node: BoardElement,
  find: (id: string) => BoardElement | undefined,
  children = board.children
): BoardElement {
  const points = [...(node.points ?? [])];
  for (const [key, at] of [
    ["source", 0],
    ["target", points.length - 1],
  ] as const) {
    const end = node[key],
      target = end?.bindId ? find(end.bindId) : undefined;
    const point =
      target && board.getArrowBindPoint(target, end.connectId, end.customOffset, children);
    if (point && at >= 0) points[at] = point;
  }
  if (
    node.points?.length === points.length &&
    points.every((point, i) => {
      const old = node.points[i];
      if (point === old) return true;
      if (!point || !old || point.x !== old.x || point.y !== old.y) return false;
      // 扩展点可能还携带额外字段，不能单凭坐标吞掉这类变化。
      return (
        (Object.keys(old).length === 2 && Object.keys(point).length === 2) ||
        JSON.stringify(old) === JSON.stringify(point)
      );
    })
  )
    return node;

  // 双端绑定节点整体同移预览（如拖动画框或多选）时，同步刚性平移手动拐点
  if (
    Array.isArray(node.waypoints) &&
    node.waypoints.length > 0 &&
    node.points?.length === 2 &&
    points.length === 2
  ) {
    return {
      ...node,
      points,
      waypoints: projectManualWaypoints(node.waypoints, node.points, points),
    };
  }

  return { ...node, points };
}

export function projectArrowTree(
  board: Board,
  children: BoardElement[],
  eligible: (node: BoardElement) => boolean,
  order?: ReadonlyMap<string, number>
): BoardElement[] {
  if (order) {
    const find = (id: string) => {
      const at = order.get(id);
      return at === undefined ? undefined : children[at];
    };
    return children.map(node =>
      eligible(node) ? projectArrow(board, node, find, children) : node
    );
  }
  const index = new Map<string, BoardElement>();
  let arrows = false;
  const collect = (nodes: BoardElement[]) => {
    for (const node of nodes) {
      index.set(node.id, node);
      if (eligible(node)) arrows = true;
      if (node.children?.length) collect(node.children);
    }
  };
  collect(children);
  if (!arrows) return children;
  const connect = (node: BoardElement): BoardElement => {
    if (eligible(node)) return projectArrow(board, node, id => index.get(id), children);
    if (!node.children?.length) return node;
    const next = node.children.map(connect);
    return next.every((child, i) => child === node.children?.[i])
      ? node
      : { ...node, children: next };
  };
  return children.map(connect);
}
