import type { Disposable, JsonValue, PluginContext } from "./contract";

export type PluginStorageSnapshot = ReadonlyMap<string, JsonValue | undefined>;

export interface PluginStorageObserverOptions {
  intervalMs?: number;
  onError?(error: unknown): void;
}

/** 插件侧有界观察，不依赖宿主额外通知或解释业务字段。 */
export function observePluginValue<T>(
  context: Pick<PluginContext, "signal"> & Partial<Pick<PluginContext, "environmentChanges">>,
  read: () => Promise<T>,
  changed: (value: T) => void | Promise<void>,
  options: PluginStorageObserverOptions = {}
): Disposable {
  const interval = options.intervalMs ?? 2000;
  if (!Number.isSafeInteger(interval) || interval < 1) throw new Error("插件观察间隔无效");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let running = false;
  let previous: string | undefined;
  let appForeground = context.environmentChanges?.isForeground?.() ?? true;
  const visible = () => appForeground && globalThis.document?.visibilityState !== "hidden";
  const active = () => !disposed && !context.signal.aborted;
  const dispose = () => {
    disposed = true;
    clearTimeout(timer);
    globalThis.document?.removeEventListener("visibilitychange", foreground);
    globalThis.window?.removeEventListener("tau:app-foreground", resume);
    globalThis.window?.removeEventListener("tau:app-background", background);
    context.signal.removeEventListener("abort", dispose);
  };
  const poll = async () => {
    if (!active() || running) return;
    running = true;
    try {
      if (!visible()) return;
      const value = await read();
      if (!active() || !visible()) return;
      const fingerprint = JSON.stringify(value === undefined ? { missing: true } : { value });
      if (fingerprint === previous) return;
      await changed(value);
      if (active()) previous = fingerprint;
    } catch (error) {
      if (active()) {
        try {
          options.onError?.(error);
        } catch {
          // 观察失败不能改变原存储，也不能停止后续重试。
        }
      }
    } finally {
      running = false;
      if (active() && visible()) timer = setTimeout(() => void poll(), interval);
    }
  };
  const foreground = () => {
    if (!active() || !visible()) return;
    clearTimeout(timer);
    void poll();
  };
  const resume = () => {
    appForeground = true;
    foreground();
  };
  const background = () => {
    appForeground = false;
    clearTimeout(timer);
  };
  if (active()) {
    globalThis.window?.addEventListener("tau:app-foreground", resume);
    globalThis.window?.addEventListener("tau:app-background", background);
    context.signal.addEventListener("abort", dispose, { once: true });
    globalThis.document?.addEventListener("visibilitychange", foreground);
    void poll();
  }
  return { dispose };
}

export function observePluginStorage(
  context: Pick<PluginContext, "storage" | "signal"> &
    Partial<Pick<PluginContext, "environmentChanges">>,
  keys: readonly string[],
  changed: (snapshot: PluginStorageSnapshot) => void | Promise<void>,
  options: PluginStorageObserverOptions = {}
): Disposable {
  if (!keys.length) throw new Error("插件存储观察范围无效");
  const selected = [...new Set(keys)];
  return observePluginValue(
    context,
    async () =>
      Promise.all(
        selected.map(async key => {
          const value = await context.storage.get(key);
          return { key, ...(value === undefined ? {} : { value }) };
        })
      ),
    values => changed(new Map(values.map(value => [value.key, value.value]))),
    options
  );
}
