import { useEffect } from "react";
import { useBoard } from "../../../hooks/useBoard";
import { PointUtil } from "../../../utils";
import { rotatePoint } from "../../../utils/tilt";
import { useMemoizedFn } from "ahooks";
import { BOARD_TO_CONTAINER } from "../../../constants/map";
import { TextBoxPadding } from "../../../constants/text-style";

interface UseHandlePointerProps {
  container: HTMLDivElement | null;
  padding: TextBoxPadding;
  isSelected: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
}

const useHandlePointer = ({
  container,
  padding,
  isSelected,
  x,
  y,
  width,
  height,
  rotation = 0,
}: UseHandlePointerProps) => {
  const board = useBoard();

  const toLocalOffset = (clientX: number, clientY: number) => {
    const currentPoint = PointUtil.screenToViewPort(board, clientX, clientY);
    if (!currentPoint) return null;
    const localPoint = rotation
      ? rotatePoint(currentPoint, { x: x + width / 2, y: y + height / 2 }, -rotation)
      : currentPoint;
    return {
      offsetX: localPoint.x - x,
      offsetY: localPoint.y - y,
    };
  };

  // 落在内边距（留 2px 容差）视为拖拽区，否则交给编辑器
  const isInPadding = (offsetX: number, offsetY: number) =>
    offsetX < padding.left - 2 ||
    offsetX > width - (padding.right - 2) ||
    offsetY < padding.top - 2 ||
    offsetY > height - (padding.bottom - 2);

  const handlePointerDown = useMemoizedFn((e: PointerEvent) => {
    if (!container) return;
    const offset = toLocalOffset(e.clientX, e.clientY);
    if (!offset) return;
    const isHitPadding = isInPadding(offset.offsetX, offset.offsetY);
    if (!isSelected && !isHitPadding) {
      e.stopPropagation();
      return;
    }
    // 内边距也在编辑器内，阻止原生聚焦，避免选中后编辑器变为 inert 时丢失键盘焦点。
    if (isHitPadding && e.button === 0) {
      e.preventDefault();
      BOARD_TO_CONTAINER.get(board)?.focus({ preventScroll: true });
    }
  });

  // 鼠标样式
  const handleOnPointerMove = useMemoizedFn((e: PointerEvent) => {
    if (!container) return;
    const offset = toLocalOffset(e.clientX, e.clientY);
    if (!offset) return;
    const isHitPadding = isInPadding(offset.offsetX, offset.offsetY);
    if (isHitPadding || isSelected) {
      container.style.cursor = "move";
    } else {
      container.style.cursor = "auto";
    }
  });

  useEffect(() => {
    if (!container) return;

    container.addEventListener("pointerdown", handlePointerDown);
    container.addEventListener("pointermove", handleOnPointerMove);

    return () => {
      container.removeEventListener("pointerdown", handlePointerDown);
      container.removeEventListener("pointermove", handleOnPointerMove);
    };
  }, [handlePointerDown, handleOnPointerMove, container]);
};

export default useHandlePointer;
