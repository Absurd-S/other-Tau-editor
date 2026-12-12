import { useEffect, useRef, type PointerEvent } from "react";
import { useOptionalPageInstanceContext } from "../../router/pageLifecycle";

const LONG_PRESS_MS = 500;
const CANCEL_DISTANCE = 10;

export function useLibraryItemPress<T>(onTap: (item: T) => void, onHold?: (item: T) => void) {
  const phase = useOptionalPageInstanceContext()?.phase;
  const press = useRef<{ pointer: number; x: number; y: number; timer?: number } | null>(null);
  const suppressClick = useRef(false);

  const stop = () => {
    window.clearTimeout(press.current?.timer);
    press.current = null;
  };

  const canHold = Boolean(onHold);
  useEffect(() => stop, [phase, canHold]);

  return (item: T) => ({
    onPointerDown(event: PointerEvent<HTMLElement>) {
      const target = event.target;
      const button = target instanceof Element && target.closest("button");
      if (button && button !== event.currentTarget) return;
      stop();
      suppressClick.current = !event.isPrimary || event.button !== 0;
      if (suppressClick.current) return;
      const element = event.currentTarget;
      press.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
      if (onHold) {
        press.current.timer = window.setTimeout(() => {
          stop();
          if (!element.isConnected) return;
          suppressClick.current = true;
          onHold(item);
        }, LONG_PRESS_MS);
      }
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const start = press.current;
      if (!start || start.pointer !== event.pointerId) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > CANCEL_DISTANCE) {
        suppressClick.current = true;
        stop();
      }
    },
    onPointerCancel() {
      suppressClick.current = true;
      stop();
    },
    onPointerLeave: stop,
    onPointerUp: stop,
    onClick() {
      if (!suppressClick.current) onTap(item);
      suppressClick.current = false;
    },
  });
}
