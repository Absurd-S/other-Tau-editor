import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { listen } from "@tauri-apps/api/event";
import { useAppContext } from "../../app/AppContext";
import { useNavigator } from "../../router";
import * as tauri from "../../services/tauri";
import type { IncomingMarkdownFile, IncomingShareBatch } from "../../types";
import { useShareIntakeI18n } from "./i18n";
import { ShareIntakeSheet } from "./ShareIntakeSheet";

type ActiveShare = {
  batch: IncomingShareBatch;
  busy: boolean;
  finishing: boolean;
  acknowledging: boolean;
  acknowledged: boolean;
  closed: boolean;
};
type ShareConsumer = {
  claimId: string;
  live: boolean;
  active: ActiveShare | null;
  request: () => void;
};

function makeClaimId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

/** 资料库 ready 后挂载于稳定宿主；原生保留批次，直到保存/取消与退出动画完成。 */
export function IncomingShareHost() {
  const { t } = useShareIntakeI18n();
  const navigator = useNavigator();
  const app = useAppContext();
  const [activeBatch, setActiveBatch] = useState<IncomingShareBatch | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const consumer = useRef<ShareConsumer | null>(null);
  const presentError = useMemoizedFn((error: unknown) => app.presentError(error, t("error.load")));
  const openMarkdown = useMemoizedFn((batchId: string, markdown: IncomingMarkdownFile) =>
    navigator.pushForResult("markdownImport", {
      title: markdown.title,
      markdown: markdown.markdown,
      shareBatchId: batchId,
    })
  );

  const advance = useMemoizedFn((owner: ShareConsumer, active: ActiveShare) => {
    if (!owner.live || owner.active !== active || !active.acknowledged || !active.closed) return;
    owner.active = null;
    setActiveBatch(null);
    owner.request();
  });
  const finish = useMemoizedFn(
    async (owner: ShareConsumer, active: ActiveShare, completed: boolean) => {
      if (owner.active !== active || (active.busy && !completed) || active.acknowledging) return;
      active.finishing = true;
      active.acknowledging = true;
      if (owner.live) setSheetOpen(false);
      try {
        await tauri.acknowledgeIncomingShare(active.batch.batchId, owner.claimId);
        active.acknowledged = true;
        advance(owner, active);
      } catch (error) {
        if (owner.live) presentError(error);
        else console.warn("[incoming-share] 批次确认失败", error);
      } finally {
        active.acknowledging = false;
      }
    }
  );

  useEffect(() => {
    let taking = false;
    let requested = false;
    const owner: ShareConsumer = {
      claimId: makeClaimId(),
      live: true,
      active: null,
      request: () => void takeIncoming(),
    };
    consumer.current = owner;
    const release = () =>
      tauri
        .releaseIncomingShare(owner.claimId)
        .catch(error => console.warn("[incoming-share] 批次退回失败", error));
    const takeIncoming = async () => {
      requested = true;
      if (owner.active) {
        if (owner.active.finishing && !owner.active.acknowledged)
          void finish(owner, owner.active, true);
        return;
      }
      if (taking || !owner.live) return;
      taking = true;
      try {
        while (requested && owner.live && !owner.active) {
          requested = false;
          const result = await tauri.takeIncomingShare(owner.claimId);
          if (!owner.live) {
            if (result.status === "batch") await release();
            break;
          }
          if (result.status === "empty") continue;
          requested = true;
          if (result.status === "skipped") {
            presentError(result.error);
            continue;
          }
          const batch = result.batch;
          const active: ActiveShare = {
            batch,
            busy: false,
            finishing: false,
            acknowledging: false,
            acknowledged: false,
            closed: Boolean(batch.markdownHandoff),
          };
          owner.active = active;
          if (batch.markdownHandoff) {
            try {
              await openMarkdown(batch.batchId, batch.markdownHandoff);
            } catch (error) {
              if (
                !(error instanceof Error) ||
                !["dismissed", "caller-dismissed"].includes(error.message)
              ) {
                owner.active = null;
                await release();
                if (owner.live) owner.claimId = makeClaimId();
                throw error;
              }
            }
            if (owner.live) await finish(owner, active, true);
          } else {
            setActiveBatch(batch);
            setSheetOpen(true);
          }
        }
      } catch (error) {
        if (owner.live) presentError(error);
        requested = false;
      } finally {
        taking = false;
        if (requested && owner.live && !owner.active) void takeIncoming();
      }
    };
    const receive = () => owner.request();
    const visible = () => {
      if (document.visibilityState !== "hidden") receive();
    };
    const fail = () => presentError(new Error("INCOMING_SHARE_READ_FAILED"));
    window.addEventListener("tau:incoming-share", receive);
    window.addEventListener("tau:incoming-share-error", fail);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("focus", receive);
    // 原生 Resumed 比 WebView visibilitychange 更可靠，注册完成后再补取一次消除注册窗口。
    let unlisten: (() => void) | undefined;
    void listen("app-foreground", receive)
      .then(stop => {
        if (!owner.live) stop();
        else {
          unlisten = stop;
          receive();
        }
      })
      .catch(error => console.warn("[incoming-share] 前台监听失败", error));
    receive();
    return () => {
      owner.live = false;
      window.removeEventListener("tau:incoming-share", receive);
      window.removeEventListener("tau:incoming-share-error", fail);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("focus", receive);
      unlisten?.();
      if (!owner.active || (!owner.active.busy && !owner.active.finishing)) void release();
      if (consumer.current === owner) consumer.current = null;
    };
  }, [advance, finish, openMarkdown, presentError]);

  const owner = consumer.current;
  const active = owner?.active;
  if (!activeBatch || !owner || !active || active.batch.batchId !== activeBatch.batchId)
    return null;
  return (
    <ShareIntakeSheet
      key={activeBatch.batchId}
      batch={activeBatch}
      open={sheetOpen}
      onBusyChange={value => {
        active.busy = value;
      }}
      onDismiss={() => void finish(owner, active, false)}
      onComplete={() => void finish(owner, active, true)}
      onClosed={() => {
        active.closed = true;
        advance(owner, active);
      }}
    />
  );
}
