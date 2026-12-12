import { memo, useRef, useSyncExternalStore } from "react";
import { useBoard, useBoardState, useSelection, usePresentationState } from "../../hooks";
import { BoardElement, type Selection } from "../../types";
import { SelectionContext } from "../../context";
import {
  BoardUtil,
  commitAttributeChange,
  commitElementChanges,
  dropSelectedDescendants,
  getArrangeTargets,
  isLockedOnBoard,
} from "../../utils";
import { ChromeGap } from "../../chrome";
import { LockButton, LockedBar, MoreMenuButton } from "./EditActions";
import FloatingAttrBar from "./FloatingAttrBar";
import { TiltSetter } from "./TiltSetter";

const AttributeSetterContent = memo(function AttributeSetterContent({
  suspended = false,
}: {
  suspended?: boolean;
}) {
  const selection = useSelection();
  const board = useBoard();
  const inspectors = board.extensions?.inspectors ?? {};

  const { isPresentationMode } = usePresentationState();

  if (isPresentationMode) return null;

  if (!selection) return null;

  const validElements = dropSelectedDescendants(board, selection.selectedElements);

  if (validElements.length > 0 && validElements.every(element => isLockedOnBoard(board, element))) {
    return (
      <FloatingAttrBar elements={validElements}>
        <LockedBar />
        <MoreMenuButton elements={validElements} />
      </FloatingAttrBar>
    );
  }

  // 多选对齐时剔除连线、锁定元素与容器（Frame/Column/MindNode 等）的内部元素，
  // 避免内部元素被独立平移破坏容器布局；容器自身移动已通过子树平移携带子元素。
  // 多选元素的情况：对齐 / 均分只作用于可对齐元素，笔触作用于全部选中元素（含连线）
  if (validElements.length > 1) {
    const alignElements = getArrangeTargets(board, validElements);
    const MultiSelectComponent = inspectors.multiselect;
    if (!MultiSelectComponent) return null;
    return (
      <FloatingAttrBar elements={validElements}>
        <MultiSelectComponent
          elements={alignElements}
          sketchTargets={validElements}
          onChange={(elements: BoardElement[]) => {
            if (!suspended) commitElementChanges(board, elements, alignElements);
          }}
        />
        <MoreMenuButton elements={validElements} />
      </FloatingAttrBar>
    );
  }

  // 单选元素的情况
  if (validElements.length === 1) {
    const element = validElements[0];

    // 导图子节点的属性条也能编辑根节点，回调需保留对应渲染时的基准。
    const children = board.children;
    const onElementChange = (next: BoardElement) => {
      if (suspended) return;
      const base =
        element.id === next.id ? element : BoardUtil.getElementById({ children }, next.id);
      if (base) commitAttributeChange(board, base, next);
    };
    const Component = inspectors[element.type];
    const tiltMax = board.extensions?.getElementDefinition(element.type)?.interaction?.tilt?.max;

    return (
      <FloatingAttrBar elements={[element]}>
        {Component && <Component onChange={onElementChange} element={element} />}
        {tiltMax && <TiltSetter element={element} max={tiltMax} onChange={onElementChange} />}
        {(Component || tiltMax) && <ChromeGap />}
        <LockButton />
        <MoreMenuButton elements={[element]} />
      </FloatingAttrBar>
    );
  }

  return null;
});

const AttributeSetter = () => {
  const board = useBoard(),
    selection = useSelection();
  const moving = useSyncExternalStore(
    board.framePresentation.subscribe,
    () => board.framePresentation.isMoving() || board.framePresentation.isRebasing(),
    () => false
  );
  const { movingStore } = useBoardState();
  const dragging = useSyncExternalStore(
    movingStore.subscribe,
    movingStore.getBoardMoving,
    () => false
  );
  const displayed = useRef<Selection | null>(null);
  const previous = useRef<Selection | null>(null);
  const visible = Boolean(selection?.selectedElements.length);
  if (visible)
    previous.current =
      selection?.selectedElements.length === 1 && selection.selectedElements[0].type === "frame"
        ? selection
        : null;
  const cached = previous.current;
  const id = cached?.selectedElements[0].id;
  const retain =
    !visible &&
    id &&
    board.children.some(node => node.id === id) &&
    (moving || board.selection.selectedElements.some(node => node.id === id));
  if (!visible && !retain) previous.current = null;
  const suspended = Boolean(retain);
  // 拖动期间属性栏已经隐藏，保持其子树和输入状态，结束时一次切回最新选区。
  if (!dragging || !displayed.current || !visible) displayed.current = selection;
  return (
    <SelectionContext.Provider value={suspended ? cached : displayed.current}>
      <div style={{ visibility: suspended ? "hidden" : undefined }} inert={suspended || undefined}>
        <AttributeSetterContent suspended={suspended} />
      </div>
    </SelectionContext.Provider>
  );
};

export default AttributeSetter;
