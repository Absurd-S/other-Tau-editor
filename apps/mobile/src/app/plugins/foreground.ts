import { bindMobileLifecycle } from "../../services/mobile-lifecycle";
import { listen } from "@tauri-apps/api/event";
import {
  APP_BACKGROUND_EVENT,
  APP_FOREGROUND_EVENT,
  createAppForegroundBridge,
} from "@tau/plugins/environment-host";

// 生命周期属于整个应用，加载插件清单或切换资料库时仍持续接收原生信号。
export let mobileForeground: ReturnType<typeof createAppForegroundBridge> | undefined;
export function startMobileForeground() {
  const bridge = createAppForegroundBridge(window);
  mobileForeground = bridge;
  const unbind = bindMobileLifecycle(bridge);
  const stop = connectPluginForeground({
    notifyForeground: bridge.resume,
    notifyBackground: bridge.background,
  });
  return () => {
    stop();
    unbind();
    bridge.dispose();
    if (mobileForeground === bridge) mobileForeground = undefined;
  };
}

export function connectPluginForeground(source: {
  notifyForeground(force?: boolean): void;
  notifyBackground(): void;
}) {
  let stopped = false;
  const releases = new Set<() => void>();
  for (const [name, callback] of [
    ["app-foreground", () => source.notifyForeground()],
    ["app-background", () => source.notifyBackground()],
    ["tauri://focus", () => source.notifyForeground(false)],
    ["tauri://blur", () => source.notifyBackground()],
  ] as const) {
    void listen(name, () => {
      if (!stopped) callback();
    })
      .then(release => {
        if (stopped) release();
        else releases.add(release);
      })
      .catch(error => {
        if (!stopped) console.warn("应用生命周期监听失败", name, error);
      });
  }
  return () => {
    stopped = true;
    for (const release of releases) release();
    releases.clear();
  };
}

/** 安全核验的周期补偿不广播生命周期，避免把轮询变成业务自动同步。 */
export function subscribePluginForeground(refresh: () => void, isForeground = () => true) {
  let stopped = false;
  let interval: number | undefined;
  let waitingForVisibility = false;
  const pause = () => {
    waitingForVisibility = false;
    window.clearInterval(interval);
    interval = undefined;
  };
  const active = () => {
    if (stopped || !isForeground()) return;
    interval ??= window.setInterval(active, 30_000);
    waitingForVisibility = document.visibilityState === "hidden";
    if (!waitingForVisibility) refresh();
  };
  window.addEventListener(APP_FOREGROUND_EVENT, active);
  window.addEventListener(APP_BACKGROUND_EVENT, pause);
  const visibility = () => {
    if (waitingForVisibility && document.visibilityState === "visible") active();
  };
  window.addEventListener("focus", visibility);
  document.addEventListener("visibilitychange", visibility);
  if (isForeground()) {
    waitingForVisibility = document.visibilityState === "hidden";
    interval = window.setInterval(active, 30_000);
  }
  return () => {
    stopped = true;
    pause();
    window.removeEventListener("focus", visibility);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener(APP_FOREGROUND_EVENT, active);
    window.removeEventListener(APP_BACKGROUND_EVENT, pause);
  };
}
