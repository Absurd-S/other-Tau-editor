import { useContext, useEffect, useRef, type RefObject } from "react";
import { ElementLockedContext } from "../context";
import { useBoard } from "./useBoard";
import type { ResizeCallbacks } from "../interactions/states/ResizingState";

interface IUseResize extends ResizeCallbacks {
  ref: RefObject<SVGElement | null>;
}

/** 手柄只发起手势；延续事件、历史和取消由交互内核统一负责。 */
export const useResize = (options: IUseResize) => {
  const { ref } = options;
  const board = useBoard();
  const locked = useContext(ElementLockedContext);
  const callbacks = useRef(options);
  callbacks.current = options;
  useEffect(() => {
    const handle = ref.current;
    if (!handle || locked) return;
    let cancel: (() => void) | undefined;
    const down = (event: PointerEvent) => {
      const cleanup = board.interactions.startResize(event, {
        onResizeStart: (...args) => callbacks.current.onResizeStart?.(...args),
        onResize: (...args) => callbacks.current.onResize?.(...args),
        onResizeEnd: (...args) => callbacks.current.onResizeEnd?.(...args),
        afterResizeCommit: (...args) => callbacks.current.afterResizeCommit?.(...args),
      });
      if (cleanup) cancel = cleanup;
    };
    handle.addEventListener("pointerdown", down);
    return () => {
      handle.removeEventListener("pointerdown", down);
      cancel?.();
    };
  }, [board, ref, locked]);
};
