import { useRef, useEffect, memo } from "react";
import type { PointerEventHandler } from "react";
import { v4 as getUuid } from "uuid";
import { throttle } from "lodash";

import { BOARD_TO_CONTAINER } from "../../constants";
import { useBoard } from "../../hooks";
import { PointUtil } from "../../utils";
import type { ArrowElement, Point, BoardElement } from "../../types";
import { ArrowConnectTracker } from "../../utils/ArrowConnectTracker";
import useMoveInAnimate from "./useMoveInAnimate";
import { getPrevArrowStylePreset } from "../../utils";

interface ArrowConnectPointProps {
  element: BoardElement;
  connectId: string;
  x: number;
  y: number;
  r: number;
  fill: string;
  fillOpacity?: number;
  onConnectStart?: () => () => void;
  /**
   * 拖出的箭头松手时没有连到任何元素：返回 true 表示由调用方接手（不提交这条箭头），
   * release 用于在接手结束后撤掉还画着的临时箭头。
   */
  onReleaseInSpace?: (event: {
    point: Point;
    clientX: number;
    clientY: number;
    release(): void;
  }) => boolean;
  onPointerEnter?: PointerEventHandler<SVGCircleElement>;
  onPointerLeave?: PointerEventHandler<SVGCircleElement>;
}

const ArrowConnectPoint = memo((props: ArrowConnectPointProps) => {
  const { x, y, r, fill, fillOpacity = 0.8, onPointerEnter, onPointerLeave } = props;

  const board = useBoard();
  const ref = useRef<SVGCircleElement>(null);
  const cancel = useRef<(() => void) | undefined>(undefined);
  const latest = useRef(props);
  latest.current = props;
  useMoveInAnimate(ref, r);
  useEffect(() => () => cancel.current?.(), [board]);

  // 只有实际按下的连接点需要订阅候选落点；框选时可能同时显示数百个连接点。
  const handlePointerDown: PointerEventHandler<SVGCircleElement> = event => {
    if (event.button !== 0 || cancel.current) return;
    const canSubmit = board.captureSubmission(props.element);
    if (!canSubmit()) return;
    event.stopPropagation();
    event.preventDefault();
    const container = BOARD_TO_CONTAINER.get(board);
    const start = PointUtil.screenToViewPort(board, event.clientX, event.clientY);
    if (!container || !start) return;
    const pointerId = event.pointerId;
    let moved = false;
    let point: Point | null = null;
    let arrow: ArrowElement | undefined;
    const tracker = new ArrowConnectTracker(board, {
      isMoved: () => moved,
      currentPoint: () => point,
      zoom: () => board.viewPort.zoom,
    });
    const detach = tracker.attach();
    const releaseOwner = props.onConnectStart?.();
    const move = throttle((e: PointerEvent) => {
      if (!canSubmit()) return;
      point = PointUtil.screenToViewPort(board, e.clientX, e.clientY);
      if (!point) return;
      moved ||= Math.hypot(point.x - start.x, point.y - start.y) * board.viewPort.zoom > 5;
      if (!moved) return;
      tracker.setAltMode(e.altKey);
      const { element, connectId } = latest.current;
      const bindStartPoint = board.getArrowBindPoint(element, connectId);
      if (!bindStartPoint) return;
      if (!arrow) {
        const preset = getPrevArrowStylePreset();
        arrow = {
          id: getUuid(),
          type: "arrow",
          lineType: preset.lineType,
          source: {
            marker: preset.sourceMarker,
            bindId: element.id,
            connectId,
          },
          target: {
            marker: preset.targetMarker,
          },
          points: [bindStartPoint, point],
          lineWidth: preset.lineWidth,
          themeColorId: preset.themeColorId,
          dashed: preset.dashed,
          dashArray: preset.dashArray,
          animated: preset.animated,
          animationSpeed: preset.animationSpeed,
        };
      }
      board.emit("tau.arrow.update", {
        arrow,
        path: [board.children.length],
        currentPoint: point,
      });
      arrow = tracker.getUpdateArrowElement(arrow, point, arrow.points.length - 1);
      board.setCreationPreview(arrow, { bounds: false });
    }, 25);

    const onMove = (e: PointerEvent) => {
      if (e.pointerId === pointerId) move(e);
    };
    const finish = (e?: Event) => {
      if (e && e instanceof PointerEvent && e.pointerId !== pointerId) return;
      if (!cancel.current) return;
      cancel.current = undefined;
      container.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", finish);
      document.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      let handedOff = false;
      const clear = () => {
        if (arrow && board.creationPreview?.element.id === arrow.id) board.setCreationPreview(null);
      };
      try {
        if (!e || !(e instanceof PointerEvent) || e.type !== "pointerup" || !canSubmit()) return;
        move(e);
        move.flush();
        if (!arrow || !point || !moved || !canSubmit()) return;
        handedOff =
          !arrow.target.bindId &&
          latest.current.onReleaseInSpace?.({
            point,
            clientX: e.clientX,
            clientY: e.clientY,
            release: clear,
          }) === true;
        if (!handedOff && canSubmit()) {
          clear();
          board.apply([{ type: "insert_node", path: [board.children.length], node: arrow }], true);
        }
      } finally {
        releaseOwner?.();
        move.cancel();
        detach();
        if (!handedOff) clear();
        board.emit("tau.arrow.custom-snap", null);
        board.emit("tau.arrow.move-end");
      }
    };
    cancel.current = finish;
    container.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", finish);
    document.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
  };

  return (
    <circle
      ref={ref}
      cx={x}
      cy={y}
      r={r}
      fill={fill}
      fillOpacity={fillOpacity}
      focusable={false}
      tabIndex={-1}
      style={{ outline: "none", touchAction: "none" }}
      onPointerDown={handlePointerDown}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    />
  );
});

export default ArrowConnectPoint;
