import { useContext, useRef, memo } from "react";

import { EHandlerPosition, Point } from "../../types";
import { PointUtil } from "../../utils";
import { useResize } from "../../hooks";
import { ElementLockedContext, ElementRotationContext } from "../../context";

interface ResizeCircleProps {
  position: EHandlerPosition;
  cx: number;
  cy: number;
  r: number;
  fill: string;
  innerRadius?: number;
  innerFill?: string;
  onResizeStart?: (startPoint: Point) => void;
  onResize: (
    position: EHandlerPosition,
    startPoint: Point,
    endPoint: Point,
    isPreserveRatio?: boolean,
    isAdsorb?: boolean
  ) => void;
  onResizeEnd?: (position: EHandlerPosition, startPoint: Point, endPoint: Point) => void;
  afterResizeCommit?: (historyGroup: string) => void;
}

const ResizeCircle = memo((props: ResizeCircleProps) => {
  const {
    position,
    cx,
    cy,
    r,
    innerRadius = r - 2,
    fill,
    innerFill = "var(--tau-bg-surface)",
    onResizeStart,
    onResize,
    onResizeEnd,
    afterResizeCommit,
  } = props;

  const ref = useRef<SVGGElement>(null);
  const locked = useContext(ElementLockedContext);
  const rotation = useContext(ElementRotationContext);

  useResize({
    ref,
    onResizeStart,
    onResize: (...args) => onResize(position, ...args),
    onResizeEnd: (...args) => onResizeEnd?.(position, ...args),
    afterResizeCommit,
  });

  if (locked) return null;

  return (
    <g
      ref={ref}
      style={{
        cursor: PointUtil.getResizeCursor(position as EHandlerPosition, rotation),
      }}
    >
      <circle cx={cx} cy={cy} r={r} fill={fill} />
      <circle cx={cx} cy={cy} r={innerRadius} fill={innerFill} />
      {/* 扩展选择范围 */}
      <circle cx={cx} cy={cy} r={r + 2} fill={"none"} />
    </g>
  );
});

export default ResizeCircle;
