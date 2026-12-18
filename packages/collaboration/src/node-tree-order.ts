import type { NodePlacement, TreeSpan } from "./node-tree";

export type RawTreeSpan = TreeSpan & { reference?: { node: string; token: string } };

/** 排序保留仍被引用的隐藏位置，输出只包含存活节点。旧位置没有新的约束时沿用原有比较规则。 */
export function orderTreeSpans(
  raw: RawTreeSpan[],
  positions: ReadonlyMap<string, NodePlacement>,
  active: ReadonlySet<string>,
  tokens: ReadonlySet<string>,
  segments: (node: string) => string[]
): TreeSpan[] {
  const groups = new Map<string, typeof raw>();
  const spans: TreeSpan[] = [];
  const needed = new Set(active);
  for (const token of needed) {
    const placement = positions.get(token);
    const anchor = placement?.split ?? placement?.order;
    if (anchor && positions.has(anchor.after)) needed.add(anchor.after);
  }
  for (const span of raw) {
    const ref = span.reference;
    if (!ref || !needed.has(ref.token)) continue;
    const placement = positions.get(ref.token);
    const anchor = placement?.split ?? placement?.order;
    if (anchor) {
      const entries = groups.get(anchor.after) ?? [];
      entries.push(span);
      groups.set(anchor.after, entries);
    }
  }
  const ranks = new Map<string, Map<string, number>>();
  const indices = new Map(raw.map((entry, index) => [entry, index]));
  const physicalOrder = (left: RawTreeSpan, right: RawTreeSpan) =>
    (indices.get(left) ?? -1) - (indices.get(right) ?? -1);
  const prefixes = new Map<string, typeof raw>();
  for (const [parentToken, entries] of groups) {
    entries.sort((left, right) => {
      const leftReference = left.reference;
      const rightReference = right.reference;
      if (!leftReference || !rightReference) return physicalOrder(left, right);
      const leftPlacement = positions.get(leftReference.token),
        rightPlacement = positions.get(rightReference.token);
      if (!leftPlacement || !rightPlacement) throw new Error("节点位置无效");
      if (leftPlacement.order?.before === rightReference.token) return -1;
      if (rightPlacement.order?.before === leftReference.token) return 1;
      const a = leftPlacement.split,
        b = rightPlacement.split;
      if (!a || !b) return physicalOrder(left, right);
      let order = ranks.get(a.node);
      if (!order) {
        order = new Map();
        for (const [index, segment] of segments(a.node).entries())
          if (!order.has(segment)) order.set(segment, index);
        ranks.set(a.node, order);
      }
      return (order.get(a.segment) ?? -1) - (order.get(b.segment) ?? -1);
    });
    if (entries.length < 2) continue;
    // 多次在同一边界前插入会形成传递约束，普通两两比较无法保证整条链的次序。
    for (const entry of entries) {
      const token = entry.reference?.token;
      if (!token) continue;
      const order = positions.get(token)?.order;
      if (!order?.pinBefore || !order.before || !needed.has(order.before)) continue;
      let next = positions.get(order.before);
      for (let i = 0; next && i < needed.size; i++) {
        const anchor = next.split ?? next.order;
        if (!anchor) break;
        if (anchor.after === parentToken) {
          const list = prefixes.get(next.token) ?? [];
          list.push(entry);
          prefixes.set(next.token, list);
          break;
        }
        if (active.has(anchor.after)) break;
        next = positions.get(anchor.after);
      }
    }
  }
  // 隐藏位置也能串起长链，按原来的深度优先顺序迭代展开。
  const emitted = new Set<string>();
  const pending: typeof raw = [];
  for (const span of raw) {
    const placement = span.reference && positions.get(span.reference.token);
    const anchor = placement && (placement.split ?? placement.order);
    if (anchor && tokens.has(anchor.after)) continue;
    pending.push(span);
    while (pending.length) {
      const entry = pending.pop();
      if (!entry) break;
      const { reference: ref, ...visible } = entry;
      if (!ref) {
        spans.push(visible);
        continue;
      }
      if (emitted.has(ref.token)) continue;
      const prefix = prefixes.get(ref.token);
      if (prefix) {
        prefixes.delete(ref.token);
        pending.push(entry);
        for (let i = prefix.length - 1; i >= 0; i--) pending.push(prefix[i]);
        continue;
      }
      emitted.add(ref.token);
      if (active.has(ref.token)) spans.push(visible);
      const children = groups.get(ref.token);
      if (children)
        for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
    }
  }
  return spans;
}
