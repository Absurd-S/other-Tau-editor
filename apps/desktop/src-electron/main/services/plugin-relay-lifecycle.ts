import type { WebContents } from "electron";

interface PluginRelay {
  release(owner: number): void;
}

const relays = new WeakMap<WebContents, Set<PluginRelay>>();

/** 同一个窗口可能同时提供多种插件能力，导航、崩溃和销毁各监听一次。 */
export function watchPluginRelay(contents: WebContents, relay: PluginRelay) {
  const existing = relays.get(contents);
  if (existing) {
    existing.add(relay);
    return;
  }
  const subscribers = new Set([relay]);
  relays.set(contents, subscribers);
  const owner = contents.id;
  const release = () => {
    for (const subscriber of subscribers) {
      try {
        subscriber.release(owner);
      } catch (error) {
        console.error("[plugin-relay] 释放窗口关联任务失败", error);
      }
    }
  };
  contents.once("destroyed", release);
  contents.on("did-navigate", release);
  contents.on("render-process-gone", release);
}
