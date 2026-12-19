import { useMemo, useSyncExternalStore } from "react";

const CHANGE = "tau:walk-prefs-changed";

// 同一窗口写入 localStorage 不触发 storage 事件。
export function notifyWalkPrefsChanged() {
  window.dispatchEvent(new Event(CHANGE));
}

function subscribe(listener: () => void) {
  window.addEventListener(CHANGE, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(CHANGE, listener);
    window.removeEventListener("storage", listener);
  };
}

export function useWalkKinds<Kind extends string>(readPrefs: () => { kinds: Kind[] }) {
  const getSnapshot = useMemo(() => {
    let previous: Kind[] | undefined;
    return () => {
      const { kinds } = readPrefs();
      if (
        !previous ||
        previous.length !== kinds.length ||
        kinds.some((kind, i) => previous?.[i] !== kind)
      ) {
        previous = kinds;
      }
      return previous;
    };
  }, [readPrefs]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
