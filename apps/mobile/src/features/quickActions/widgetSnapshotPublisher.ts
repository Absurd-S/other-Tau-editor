import type { ContentWriteContext } from "../../services/content-write-context";
import type { WidgetSnapshot } from "../../types";

type Delivery = { snapshot: WidgetSnapshot; context: ContentWriteContext; key: string };

/** 合并等待中的快照；成功回执后才去重，写失败可由下一次刷新重试。 */
export function createWidgetSnapshotPublisher(
  write: (snapshot: WidgetSnapshot, context: ContentWriteContext) => Promise<void>,
  onError: (error: unknown) => void
) {
  let pending: Delivery | null = null;
  let running: Promise<void> | null = null;
  let deliveredKey = "";

  const drain = async () => {
    while (pending) {
      const next = pending;
      pending = null;
      if (next.key === deliveredKey) continue;
      try {
        await write(next.snapshot, next.context);
        deliveredKey = next.key;
      } catch (error) {
        onError(error);
      }
    }
  };

  const start = (): Promise<void> => {
    running = drain().finally(() => {
      running = null;
      if (pending) return start();
    });
    return running;
  };

  return {
    publish(snapshot: WidgetSnapshot, context: ContentWriteContext) {
      const key = JSON.stringify([context, { ...snapshot, updatedAt: 0 }]);
      pending = { snapshot, context, key };
      return running ?? start();
    },
    clear() {
      pending = null;
    },
  };
}
