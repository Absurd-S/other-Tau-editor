import { useMemo, useSyncExternalStore } from "react";
import { useWhiteboardAPI } from "./context";
import type { BoardElement } from "../types/element";
import { DEFAULT_PAGE_SKETCH } from "../types/sketch";

export function usePageSketch() {
  const api = useWhiteboardAPI();
  // 元素几何变化不影响画风，订阅期间只在画风事件上重新读取不可变快照。
  const store = useMemo(() => {
    const read = () => api.getSnapshot().sketch ?? DEFAULT_PAGE_SKETCH;
    let page = read();
    return {
      subscribe(listener: () => void) {
        const update = () => {
          page = read();
          listener();
        };
        api.on("sketch:change", update);
        page = read();
        return () => api.off("sketch:change", update);
      },
      snapshot: () => page,
    };
  }, [api]);
  return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
}

/** 订阅所属画布的画风，元素和 owner 的覆盖仍由内核统一解析。 */
export function useSketch(element: BoardElement, owner?: BoardElement) {
  const api = useWhiteboardAPI();
  usePageSketch();
  return api.getSketch(element, owner);
}
