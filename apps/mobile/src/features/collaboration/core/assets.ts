import { withCollaborationTransfer } from "../../../services/collaboration-transfers";
import {
  isCollaborationResource,
  isVideoResource,
  collectNodeDocumentResources,
  type SharedContent,
  type ContentNode,
} from "@tau/collaboration";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import * as tauri from "../../../services/tauri";
import { localizeFragmentResources, prepareDocumentResources } from "./resources";
import type { RuntimeSession } from "./types";
import type { CollaborationManager } from "./manager";
import { describeError } from "./utils";

export function resourceContext(_manager: CollaborationManager, session: RuntimeSession) {
  return { serverUrl: session.info.serverUrl, documentId: session.info.id };
}

export function assertResourceSession(manager: CollaborationManager, session: RuntimeSession) {
  if (
    manager.sessions.get(session.info.id) !== session ||
    session.info.status !== "active" ||
    session.info.leaving ||
    session.info.frozen
  )
    throw new Error("协作资源会话已变化，请重新打开正文");
}

async function preparingAsset<T>(session: RuntimeSession, apply: () => Promise<T>) {
  session.preparingAssets = (session.preparingAssets ?? 0) + 1;
  try {
    return await apply();
  } finally {
    session.preparingAssets--;
  }
}

export async function prepareResource(
  manager: CollaborationManager,
  documentId: string,
  source: string | ((options: { transferId: string; signal: AbortSignal }) => Promise<string>)
): Promise<string> {
  const session = manager.sessions.get(documentId);
  if (!session) throw new Error("协作会话尚未就绪");
  manager.assertResourceSession(session);
  if (session.info.role !== "owner") throw new Error("成员图片必须直接上传协作服务器");
  return preparingAsset(session, () =>
    withCollaborationTransfer(documentId, async (transferId, signal) => {
      const reference = typeof source === "string" ? source : await source({ transferId, signal });
      signal.throwIfAborted();
      manager.assertResourceSession(session);
      const mapped = await tauri.collabResource<Record<string, string>>(
        manager.resourceContext(session),
        "prepare",
        [reference],
        true,
        transferId
      );
      signal.throwIfAborted();
      manager.assertResourceSession(session);
      await manager.notePendingAssets(session);
      manager.assertResourceSession(session);
      return mapped[reference];
    })
  );
}

export async function uploadSharedResource(
  manager: CollaborationManager,
  documentId: string,
  file: File
): Promise<string> {
  const session = manager.sessions.get(documentId);
  if (!session) throw new Error("协作会话尚未就绪");
  manager.assertResourceSession(session);
  if (session.info.role !== "editor" && !isVideoResource(file.name, file.type))
    throw new Error("作者图片必须使用自己的存储配置");
  return preparingAsset(session, async () => {
    const reference = await tauri.uploadResource({
      fileName: file.name,
      mimeType: file.type || "application/octet-stream",
      content: file,
      collaboration: manager.resourceContext(session),
    });
    manager.assertResourceSession(session);
    await manager.notePendingAssets(session);
    return reference;
  });
}

export function resolveResource(
  manager: CollaborationManager,
  documentId: string,
  reference: string
): Promise<string> {
  const session = manager.sessions.get(documentId);
  if (!session) return Promise.reject(new Error("协作会话尚未就绪"));
  return isCollaborationResource(reference)
    ? tauri.collabResource<string>(manager.resourceContext(session), "resolve", [reference])
    : Promise.resolve(reference);
}

export async function prepareFragment(
  manager: CollaborationManager,
  documentId: string,
  sourceId: string,
  content: ContentNode[],
  contracts: ContentContractDictionary
) {
  const session = manager.sessions.get(documentId);
  if (!session) throw new Error("协作会话尚未就绪");
  manager.assertResourceSession(session);
  return preparingAsset(session, async () => {
    let value: SharedContent = {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: await localizeFragmentResources(sourceId, content, contracts),
    };
    value = await prepareDocumentResources(manager.resourceContext(session), value, contracts);
    manager.assertResourceSession(session);
    await manager.notePendingAssets(session);
    return value.content;
  });
}

export async function notePendingAssets(manager: CollaborationManager, session: RuntimeSession) {
  session.resourceGeneration = (session.resourceGeneration ?? 0) + 1;
  const pending = await tauri.collabResource<boolean>(manager.resourceContext(session), "pending");
  manager.assertResourceSession(session);
  session.assetsPending ||= pending;
  if (session.assetsPending) {
    manager.pauseProvider(session);
    session.info.pending = true;
  }
  session.resourcesDirty = true;
  await manager.persist(session);
  manager.changed();
  void manager
    .processResources(session)
    .catch(error => console.warn("[collab] 协作资源处理失败", { session: session.info.id }, error));
}

export function processResources(
  manager: CollaborationManager,
  session: RuntimeSession
): Promise<void> {
  if (session.resourceTask) return session.resourceTask;
  const active = () =>
    !manager.transfersPaused &&
    !session.suspended &&
    manager.sessions.get(session.info.id) === session &&
    session.info.status === "active";
  const check = () => {
    if (!active()) throw new DOMException("协作资源任务已暂停", "AbortError");
  };
  if (!active()) {
    session.resourcesDirty = true;
    return Promise.resolve();
  }
  session.resourcesDirty = false;
  const task: Promise<void> = (async () => {
    await manager.flushCache(session.info.id);
    check();
    while (session.assetsPending) {
      const generation = session.resourceGeneration;
      await tauri.collabResource(manager.resourceContext(session), "flush");
      check();
      const pending = await tauri.collabResource<boolean>(
        manager.resourceContext(session),
        "pending"
      );
      check();
      session.assetsPending = pending || session.resourceGeneration !== generation;
      if (session.assetsPending) continue;
      // 图片提交成功后仍要等文档协议确认，不能提前清掉离线编辑。
      session.info.pending = !session.provider?.synced || session.provider.hasUnsyncedChanges;
      if (!session.info.leaving && !session.info.frozen) {
        if (
          session.provider &&
          manager.transports.get(session.info.serverUrl)?.shouldConnect !== false
        )
          session.provider.attach();
        else manager.attach(session);
      }
    }
    if (session.info.role === "owner") {
      const references = collectNodeDocumentResources(session.doc).filter(isCollaborationResource);
      if (references.length)
        await tauri.collabResource(manager.resourceContext(session), "localize", references);
      check();
      await manager.project(session.info.id, undefined, async () => check(), true);
    }
    check();
    if (session.info.error?.startsWith("协作图片尚未保存：")) session.info.error = undefined;
    await manager.persist(session);
    manager.changed();
  })()
    .catch(failure => {
      session.resourcesDirty = true;
      if (!active()) return;
      session.info.error = `协作图片尚未保存：${describeError(failure, "请稍后重试")}`;
      manager.changed();
      throw failure;
    })
    .finally(() => {
      if (session.resourceTask === task) session.resourceTask = undefined;
    })
    .then(() => {
      // 旧任务进入本地化或投影后仍可能有新图入队，后台没有轮询兜底。
      if (session.assetsPending && active()) return processResources(manager, session);
    });
  session.resourceTask = task;
  return task;
}
