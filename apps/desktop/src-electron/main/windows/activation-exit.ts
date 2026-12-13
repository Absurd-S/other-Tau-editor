import type { BrowserWindow, Event } from "electron";

const guarded = new Set<BrowserWindow>();
const quitting = new WeakSet<BrowserWindow>();
export function deferActivationQuit() {
  for (const window of guarded) {
    if (window.isDestroyed()) continue;
    quitting.add(window);
    window.show();
    window.webContents.send("database:activation-leave", "quit");
    return true;
  }
  return false;
}

export function consumeActivationQuit(window: BrowserWindow) {
  return quitting.delete(window);
}

export function guardActivationExit(window: BrowserWindow) {
  const close = (event: Event) => {
    event.preventDefault();
    window.webContents.send("database:activation-leave", "close");
  };
  guarded.add(window);
  window.prependListener("close", close);
  return () => {
    guarded.delete(window);
    window.removeListener("close", close);
  };
}
