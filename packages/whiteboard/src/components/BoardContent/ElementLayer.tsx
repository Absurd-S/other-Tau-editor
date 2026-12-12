import { isValidElement, memo, useCallback, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type Board from "../../Board";
import type { BoardElement, IBoardPlugin } from "../../types";
type VisibleElement = ReturnType<Board["filterElementsInViewport"]>[number];

type Placement = { id: string; parent?: string; frame: boolean };
function move(parent: SVGGElement, node: SVGGElement, before: SVGGElement | null) {
  if (node.parentNode === parent && node.nextSibling === before) return;
  if (node.isConnected && parent.isConnected && typeof parent.moveBefore === "function")
    parent.moveBefore(node, before);
  else parent.insertBefore(node, before);
}

interface ContainerRegistry {
  root: SVGGElement | null;
  container(id: string): SVGGElement;
  inkBlock(id: string): number;
  frame(id: string, node: SVGGElement): () => void;
  slot(id: string, node: SVGGElement): () => void;
  commit(placements: Placement[]): void;
  suspend(): void;
}

class ElementContainers {
  root: SVGGElement | null = null;
  private portals = new Map<string, SVGGElement>();
  private frames = new Map<string, SVGGElement>();
  private slots = new Map<string, SVGGElement>();
  private children = new Map<string | undefined, string[]>();
  private active = true;
  private readonly inkBlocks = new WeakMap<SVGGElement, number>();
  private nextInk = 0;

  inkBlock(id: string) {
    const container = this.container(id);
    let block = this.inkBlocks.get(container);
    if (block === undefined) {
      block = Math.floor(this.nextInk++ / 64);
      this.inkBlocks.set(container, block);
    }
    return block;
  }

  container(id: string) {
    let node = this.portals.get(id);
    if (!node) {
      node = document.createElementNS("http://www.w3.org/2000/svg", "g");
      node.dataset.elementHost = id;
      // React portal 在 SVG 宿主挂载焦点事件代理，Chromium 会将其判为可鼠标聚焦元素；禁掉原生轮廓
      node.style.outline = "none";
      this.portals.set(id, node);
    }
    return node;
  }

  frame(id: string, node: SVGGElement) {
    this.frames.set(id, node);
    return () => {
      if (this.frames.get(id) === node) this.frames.delete(id);
    };
  }

  slot(id: string, node: SVGGElement) {
    this.slots.set(id, node);
    this.arrange(node, this.children.get(id) ?? []);
    return () => {
      if (this.slots.get(id) !== node) return;
      // React 删除画框时，子元素的 portal 仍存活，先保持它们连接到同一份文档。
      if (this.active && this.root)
        for (const childId of this.children.get(id) ?? []) {
          const child = this.portals.get(childId);
          if (child?.parentNode === node) move(this.root, child, null);
        }
      this.slots.delete(id);
    };
  }

  private arrange(parent: SVGGElement, ids: string[]) {
    let before: SVGGElement | null = null;
    for (let index = ids.length - 1; index >= 0; index--) {
      const node = this.frames.get(ids[index]) ?? this.portals.get(ids[index]);
      if (!node) continue;
      move(parent, node, before);
      before = node;
    }
  }

  commit(placements: Placement[]) {
    this.active = true;
    const children = new Map<string | undefined, string[]>(),
      portals = new Set<string>();
    for (const placement of placements) {
      const list = children.get(placement.parent) ?? [];
      list.push(placement.id);
      children.set(placement.parent, list);
      if (!placement.frame) portals.add(placement.id);
    }
    this.children = children;
    // 先移除已退出的宿主，避免按即将失效的相邻关系移动仍在原位的元素。
    for (const [id, node] of this.portals)
      if (!portals.has(id)) {
        node.remove();
        this.portals.delete(id);
      }
    if (this.root) this.arrange(this.root, children.get(undefined) ?? []);
    for (const [id, slot] of this.slots) this.arrange(slot, children.get(id) ?? []);
  }

  suspend() {
    this.active = false;
  }
}

function FrameChildren({ containers, id }: { containers: ContainerRegistry; id: string }) {
  const ref = useRef<SVGGElement>(null);
  useLayoutEffect(() => {
    if (ref.current) return containers.slot(id, ref.current);
  }, [containers, id]);
  return <g ref={ref} />;
}

const FrameHost = memo(function FrameHost({
  board,
  plugin,
  element,
  containers,
}: {
  board: Board;
  plugin: IBoardPlugin;
  element: BoardElement;
  containers: ContainerRegistry;
}) {
  const ref = useRef<SVGGElement>(null);
  useLayoutEffect(() => {
    if (ref.current) return containers.frame(element.id, ref.current);
  }, [containers, element.id]);
  return (
    <g ref={ref}>
      {board.renderPluginElement(plugin, element, [
        <FrameChildren key={element.id} containers={containers} id={element.id} />,
      ])}
    </g>
  );
});

/** 按宿主分组，新增一笔时跳过未变的历史笔迹。画框收纳或重排不改变 portal 所有权。 */
const InkBlock = memo(
  function InkBlock({
    board,
    containers,
    nodes,
    liveText,
  }: {
    board: Board;
    containers: ContainerRegistry;
    nodes: VisibleElement[];
    liveText: boolean;
    plugin: IBoardPlugin;
  }) {
    return nodes.map(node =>
      createPortal(
        board.renderVisibleElements([node], liveText),
        containers.container(node.element.id),
        node.element.id
      )
    );
  },
  (before, after) =>
    before.board === after.board &&
    before.containers === after.containers &&
    before.plugin === after.plugin &&
    before.liveText === after.liveText &&
    before.nodes.length === after.nodes.length &&
    before.nodes.every(
      (node, index) =>
        node.element === after.nodes[index].element &&
        !node.children.length &&
        !after.nodes[index].children.length
    )
);

/** 根元素和画框直接子元素共享 React 所有权，分栏等内部结构仍由各自插件渲染。 */
export function ElementLayer({
  board,
  elements,
  liveText,
}: {
  board: Board;
  elements: VisibleElement[];
  liveText: boolean;
}) {
  const ref = useRef<ContainerRegistry | null>(null);
  if (!ref.current) ref.current = new ElementContainers();
  const containers = ref.current;
  const root = useCallback(
    (node: SVGGElement | null) => {
      containers.root = node;
    },
    [containers]
  );
  const placements: Placement[] = [];
  const ink = new Map<number, VisibleElement[]>();
  const pen = board.getPlugin("handwrite");
  const render = (node: VisibleElement, parent?: string): React.ReactNode => {
    const { element } = node;
    if (pen && element.type === "handwrite") {
      placements.push({ id: element.id, parent, frame: false });
      const block = containers.inkBlock(element.id);
      const batch = ink.get(block);
      if (batch) batch.push(node);
      else ink.set(block, [node]);
      return [];
    }
    const plugin = board.getPlugin(element.type);
    const frame = !parent && element.type === "frame" && plugin;
    placements.push({ id: element.id, parent, frame: Boolean(frame) });
    if (frame) {
      const visible = board.capabilityService.getVisibleChildren(
        element,
        node.children.map(child => child.element)
      );
      const children = new Map(node.children.map(child => [child.element.id, child]));
      return [
        <FrameHost
          key={element.id}
          board={board}
          plugin={plugin}
          element={element}
          containers={containers}
        />,
        ...visible.flatMap(child => {
          const tree = children.get(child.id);
          return tree ? [render(tree, element.id)] : [];
        }),
      ];
    }
    return createPortal(
      board.renderVisibleElements([node], liveText),
      containers.container(element.id),
      element.id
    );
  };
  const nodes = elements.flatMap(node => {
    const rendered = render(node);
    return Array.isArray(rendered) ? rendered : [rendered];
  });
  useLayoutEffect(() => containers.commit(placements));
  useLayoutEffect(() => () => containers.suspend(), [containers]);
  // React 重插画框组会重载其中的 iframe；绘制顺序由 registry 的保活移动维护。
  const frames = [],
    portals = [];
  for (const node of nodes) {
    if (isValidElement(node) && node.type === FrameHost) frames.push(node);
    else portals.push(node);
  }
  frames.sort((a, b) =>
    String(a.key) < String(b.key) ? -1 : String(a.key) > String(b.key) ? 1 : 0
  );
  return (
    <g ref={root}>
      {frames}
      {portals}
      {pen &&
        Array.from(ink, ([block, nodes]) => (
          <InkBlock
            key={block}
            board={board}
            liveText={liveText}
            containers={containers}
            plugin={pen}
            nodes={nodes}
          />
        ))}
    </g>
  );
}
