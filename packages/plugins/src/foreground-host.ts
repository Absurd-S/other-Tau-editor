export const APP_FOREGROUND_EVENT = "tau:app-foreground";
export const APP_BACKGROUND_EVENT = "tau:app-background";

/** 应用生命周期与页面保活分开；原生恢复不依赖 WebView 是否补发可见性事件。 */
export function createAppForegroundBridge(viewport: Window, debounceMs = 500) {
  const owner = viewport.document;
  let stopped = false;
  let foreground = owner.visibilityState !== "hidden";
  let hiddenSince = foreground ? undefined : Date.now();
  let missedResume = false;
  const listeners = new Set<() => void>();
  const update = () => {
    const visible = foreground && owner.visibilityState !== "hidden";
    if (visible === (hiddenSince === undefined)) return;
    hiddenSince = visible ? undefined : Date.now();
    for (const listener of listeners) listener();
  };
  let timer: number | undefined;
  const clear = () => {
    if (timer !== undefined) viewport.clearTimeout(timer);
    timer = undefined;
  };
  const background = () => {
    if (stopped) return;
    clear();
    const changed = foreground;
    foreground = false;
    missedResume = false;
    update();
    if (changed) viewport.dispatchEvent(new Event(APP_BACKGROUND_EVENT));
  };
  // 原生恢复可能先于可见性变化，WebView 也可能完全漏发焦点事件。
  const publishResume = (remaining: number) => {
    timer = undefined;
    if (stopped || !foreground) return;
    update();
    const hidden = owner.visibilityState === "hidden";
    if (!missedResume || !hidden) viewport.dispatchEvent(new Event(APP_FOREGROUND_EVENT));
    missedResume = hidden;
    if (hidden && remaining > 0 && !stopped && foreground)
      timer = viewport.setTimeout(() => publishResume(remaining - 1), 500);
  };
  const resume = (force = true) => {
    if (stopped || (!force && owner.visibilityState === "hidden")) return;
    const changed = !foreground;
    foreground = true;
    update();
    if (!changed && !force && !missedResume) return;
    missedResume = false;
    clear();
    timer = viewport.setTimeout(() => publishResume(10), debounceMs);
  };
  const focus = () => resume(false);
  const visibility = () => (owner.visibilityState === "hidden" ? background() : focus());
  owner.addEventListener("visibilitychange", visibility);
  viewport.addEventListener("focus", focus);
  viewport.addEventListener("blur", background);
  viewport.addEventListener("pagehide", background);
  viewport.addEventListener("pageshow", focus);
  return {
    resume,
    background,
    isForeground: () => foreground && !stopped,
    hiddenSince: () => hiddenSince,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      stopped = true;
      clear();
      owner.removeEventListener("visibilitychange", visibility);
      viewport.removeEventListener("focus", focus);
      viewport.removeEventListener("blur", background);
      viewport.removeEventListener("pagehide", background);
      viewport.removeEventListener("pageshow", focus);
      listeners.clear();
    },
  };
}
