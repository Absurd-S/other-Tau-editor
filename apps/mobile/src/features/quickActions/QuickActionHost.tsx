import { useEffect, useRef, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { useAppContext } from "../../app/AppContext";
import { switchTabScreen, useNavigator } from "../../router";
import {
  activeDatabase,
  databaseReplacementState,
  subscribeDatabaseReplacement,
} from "../../services/database-runtime";
import * as tauri from "../../services/tauri";
import type { QuickActionPayload } from "../../types";
import { resolveQuickActionNavigation } from "./quickActionRouter";

/** 稳定宿主持有尚未导航的动作，切库不丢弃已从原生取出的请求。 */
export function QuickActionHost() {
  const navigator = useNavigator();
  const app = useAppContext();
  const database = app.bootstrap.databases?.activeDatabase ?? "";
  const replacement = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    databaseReplacementState(database)
  );
  const currentDatabase = useRef(database);
  currentDatabase.current = database;
  const request = useRef<(() => void) | null>(null);
  const requestId = useRef(0);

  useEffect(() => {
    let live = true;
    let running = false;
    let requested = false;
    let pending: QuickActionPayload | null = null;
    const ready = () =>
      live &&
      currentDatabase.current !== "" &&
      activeDatabase() === currentDatabase.current &&
      !databaseReplacementState(currentDatabase.current).active;

    const receive = async () => {
      requested = true;
      if (running || !ready()) return;
      running = true;
      try {
        while (ready() && requested) {
          requested = false;
          const owner = currentDatabase.current;
          const version = databaseReplacementState(owner).version;
          pending ??= await tauri.takeQuickAction();
          if (!pending) continue;
          if (!ready()) break;
          const action = pending;
          // 系统入口按点击时的排期导航，不使用可能已经过期的页面缓存。
          const decks = action.action === "flashcard" ? await tauri.flashcardListDecks() : [];
          if (!ready()) break;
          if (
            currentDatabase.current !== owner ||
            databaseReplacementState(owner).version !== version
          ) {
            requested = true;
            continue;
          }
          const target = resolveQuickActionNavigation(action, decks);
          if (target.type === "tab") {
            switchTabScreen(navigator, target.key);
          } else {
            const params =
              target.key === "quickCapture" || target.key === "todo"
                ? { ...target.params, requestId: ++requestId.current }
                : target.params;
            navigator.push(target.key, params);
          }
          pending = null;
          requested = true;
        }
      } catch (error) {
        console.warn("[quick-action] 入口处理失败，前台恢复后重试", error);
      } finally {
        running = false;
      }
    };
    const onEvent = () => void receive();
    request.current = onEvent;
    const onVisible = () => {
      if (document.visibilityState !== "hidden") onEvent();
    };
    window.addEventListener("tau:quick-action", onEvent);
    document.addEventListener("visibilitychange", onVisible);
    let unlisten: (() => void) | undefined;
    void listen("app-foreground", onEvent)
      .then(stop => {
        if (!live) stop();
        else {
          unlisten = stop;
          onEvent();
        }
      })
      .catch(error => console.warn("[quick-action] 前台监听失败", error));
    onEvent();
    return () => {
      live = false;
      request.current = null;
      window.removeEventListener("tau:quick-action", onEvent);
      document.removeEventListener("visibilitychange", onVisible);
      unlisten?.();
    };
  }, [navigator]);

  useEffect(() => {
    request.current?.();
  }, [database, replacement.active, replacement.version]);
  return null;
}
