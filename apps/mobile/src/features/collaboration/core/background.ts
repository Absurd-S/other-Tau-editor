import { startBackgroundTask } from "../../../services/mobile-lifecycle";
import {
  hasCollaborationTransfers,
  limitCollaborationTransfers,
} from "../../../services/collaboration-transfers";
import type { CollaborationManager } from "./manager";
import type { RuntimeSession } from "./types";

export interface CollaborationBackgroundPeriod {
  until: number;
  cancel(): void;
  paused: boolean;
  viewing: WeakSet<RuntimeSession>;
}

function pauseTransfers(manager: CollaborationManager, period: CollaborationBackgroundPeriod) {
  if (period.paused) return;
  period.paused = true;
  period.cancel();
  limitCollaborationTransfers(Date.now());
  for (const session of manager.sessions.values()) {
    session.suspended = true;
    if (session.provider?.isAttached) manager.pauseProvider(session);
    session.info.connection = "offline";
  }
  for (const transport of manager.transports.values()) transport.disconnect();
  manager.changed();
}

export function enterBackground(manager: CollaborationManager) {
  if (manager.stopped || manager.background) return;
  const period: CollaborationBackgroundPeriod = {
    ...startBackgroundTask(() => {
      if (manager.background === period && !manager.stopped) pauseTransfers(manager, period);
    }),
    paused: false,
    viewing: new WeakSet(),
  };
  manager.lifecycleVersion++;
  manager.background = period;
  for (const socket of manager.eventSockets.values()) socket.close();
  manager.eventSockets.clear();

  let pending = hasCollaborationTransfers();
  for (const session of manager.sessions.values()) {
    const activity = session.awareness.getLocalState()?.activity;
    if (activity === "editing" || activity === "viewing") period.viewing.add(session);
    if (session.provider?.isAttached && session.awareness.getLocalState()) {
      // 服务端可能忽略 null 删除帧，先单独发送不含选区的后台状态。
      session.awareness.setLocalState({
        user: { id: manager.deviceId, name: manager.nickname },
        activity: "background",
      });
      session.provider.flushPendingUpdates();
    }
    session.awareness.setLocalState(null);
    if (session.info.status !== "active") continue;
    const edits =
      session.info.pending ||
      session.provider?.hasUnsyncedChanges ||
      session.pendingUpdates.length ||
      session.saveError;
    const resources =
      session.assetsPending ||
      session.resourceTask ||
      (session.info.role === "owner" && session.resourcesDirty);
    if (!edits && !resources && !session.preparingAssets && !session.info.leaving) continue;
    pending = true;
    if (session.provider?.isAttached) session.provider.flushPendingUpdates();
    // 复用写入队列与图片任务，避免重复上传或把未知回执当成已确认。
    const work =
      resources && !session.info.leaving
        ? manager.processResources(session)
        : manager.flushCache(session.info.id);
    void work.catch(() => {
      // 保存和图片处理失败已写入会话状态，下一次前台恢复再处理。
    });
  }
  if (!pending) period.until = Date.now();
  if (Date.now() >= period.until) pauseTransfers(manager, period);
  else limitCollaborationTransfers(period.until);
}

export function leaveBackground(manager: CollaborationManager) {
  const period = manager.background;
  if (!period) return;
  period.cancel();
  if (Date.now() >= period.until) pauseTransfers(manager, period);
  manager.lifecycleVersion++;
  manager.listing = undefined;
  manager.refreshing = undefined;
  manager.background = undefined;
  limitCollaborationTransfers();
  for (const session of manager.sessions.values()) {
    if (session.info.status !== "active" || session.awareness.getLocalState()) continue;
    session.awareness.setLocalState({
      user: { id: manager.deviceId, name: manager.nickname },
      activity: period.viewing.has(session) ? "viewing" : "background",
    });
  }
}
