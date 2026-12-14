import * as tauri from "./tauri";
import { replicaDiagnosticId } from "@tau/database-replication/diagnostics";
import type { PreparationTrace } from "./content-history-preparation";
import { indexCacheRecoveryPage, prepareNodeResourceUpdate } from "@tau/collaboration";
import * as Y from "yjs";
import { NativeCacheRecovery } from "./cache-recovery";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import { hasContentWriters, flushContentWriters } from "./contentWriteCoordinator";
import { flushRetiredLocalContent } from "./localContentRetirement";
import { loadLocalContent, localContentCacheId, projectLocalContent } from "./load-local-content";
import { LocalContentCheckpoint } from "./local-content-checkpoint";
import { publishContentUpdate } from "../features/cards/contentSyncBus";
import { parseInvokeError } from "./errors";

export type ContentPreparationResult =
  | {
      contentId: number;
      cacheId: string;
      status: "prepared" | "pending" | "deleted" | "shared";
      stateHash?: string;
      pending?: boolean;
    }
  | {
      contentId: number;
      cacheId?: string;
      status: "failed";
      error: string;
      trace: PreparationTrace;
      retryMs: number;
    };

/** 后台只保存缓存前缀的候选并确认提示，原日志、草稿和会话保持原样。 */
export async function prepareLocalContent(
  contentId: number,
  context: ContentWriteContext,
  checkScope?: () => void,
  cacheHint?: tauri.LocalCachePreparationEntry,
  legacyOriginalMissing = false,
  trace: PreparationTrace = { step: "read" }
): Promise<ContentPreparationResult> {
  const check = () => {
    assertContentWriteContext(context);
    checkScope?.();
  };
  check();
  if (!Number.isSafeInteger(contentId) || contentId <= 0) throw new Error("内容 ID 不合法");
  let cacheId = cacheHint?.cacheId ?? "";
  try {
    const source = await tauri.getContentDetail(contentId);
    check();
    trace.step = "identity";
    if (!source.librarySourceId || !source.documentId) throw new Error("正文来源身份尚未建立");
    const library = source.librarySourceId,
      document = source.documentId;
    trace.documentHash = replicaDiagnosticId(document);
    cacheId = localContentCacheId(source, context);
    if (
      cacheHint &&
      (cacheHint.contentId !== contentId ||
        cacheHint.cacheId !== cacheId ||
        cacheHint.librarySourceId !== library ||
        cacheHint.documentId !== document ||
        cacheHint.createdAt !== source.createTime)
    )
      throw new Error("CONTENT_SOURCE_CONFLICT: 缓存准备项与当前正文身份不一致");
    if (hasContentWriters(library, document)) {
      trace.step = "editor";
      await tauri.readContentState(source, context);
      check();
      const writers = await flushContentWriters(library, document, source);
      check();
      const current = await tauri.getContentDetail(contentId);
      check();
      if (
        current.librarySourceId !== library ||
        current.documentId !== document ||
        current.createTime !== source.createTime
      )
        throw new Error("CONTENT_SOURCE_CONFLICT: 正文来源已变化，原输入已保留");
      trace.step = "history";
      const history =
        current.stateHash && !current.stateIntent && writers && !writers.pending
          ? await tauri.prepareContentHistory(context, current, trace)
          : undefined;
      check();
      return {
        contentId,
        cacheId,
        status: current.stateHash && !current.stateIntent ? "prepared" : "pending",
        stateHash: current.stateHash ?? undefined,
        pending:
          !writers ||
          writers.pending ||
          !current.stateHash ||
          Boolean(current.stateIntent) ||
          !history?.prepared,
      };
    }
    const checkClosed = () => {
      check();
      if (hasContentWriters(library, document))
        throw new Error("CONTENT_SESSION_CHANGED: 编辑视图已接管正文，后台候选停止提交");
    };
    trace.step = "cache";
    await flushRetiredLocalContent(JSON.stringify([context.database, context.version, cacheId]));
    checkClosed();
    const loaded = await loadLocalContent({
      source,
      context,
      cacheId,
      cacheMode: "read-only",
      legacyOriginalMissing,
      check: checkClosed,
      load: () => tauri.getContentDetail(contentId),
      project: projectLocalContent,
    });
    trace.step = "checkpoint";
    let checkpoint: LocalContentCheckpoint | undefined;
    try {
      let cacheReceipt =
        loaded.cached && Object.freeze({ cacheId, cacheRevision: loaded.cached.revision });
      checkpoint = new LocalContentCheckpoint(loaded.doc, loaded.source, loaded.base, context, {
        assertActive: checkClosed,
        load: () => tauri.getContentDetail(contentId),
        read: detail => tauri.readContentState(detail, context),
        flush: async () => {
          checkClosed();
        },
        observed: async () => {
          checkClosed();
        },
        initialMetadata: loaded.metadata,
        paths: loaded.paths,
        recover: async (head, base) => {
          const revision = await loaded.recover(head, base);
          if (revision) cacheReceipt = Object.freeze({ cacheId, cacheRevision: revision });
          if (legacyOriginalMissing) {
            const resources = await prepareNodeResourceUpdate(
              Y.encodeStateAsUpdate(loaded.doc),
              (reference, field) =>
                tauri.prepareLibraryResource(context, library, reference, field, true),
              checkClosed
            );
            checkClosed();
            if (resources) Y.applyUpdate(loaded.doc, resources, "resource-preparation");
          }
        },
        hasDrafts: () => Boolean(loaded.cached?.inputDrafts.length),
      });
      const saved = await checkpoint.save(
        payload => tauri.updateContent({ ...payload, ...(cacheReceipt ? { cacheReceipt } : {}) }),
        { force: Boolean(cacheReceipt) }
      );
      checkClosed();
      trace.step = "history";
      const history = await tauri.prepareContentHistory(context, saved, trace);
      checkClosed();
      trace.step = "confirm-cache";
      const confirmed = cacheReceipt
        ? await tauri.confirmPreparedContentCache(context, saved, cacheReceipt)
        : true;
      checkClosed();
      publishContentUpdate({
        contentId,
        sourceId: "local-content-preparation",
        content: saved.content,
        count: saved.count,
        updateTime: saved.updateTime,
        document: saved,
      });
      return {
        contentId,
        cacheId,
        status: "prepared",
        stateHash: saved.stateHash ?? undefined,
        pending: checkpoint.dirty || !confirmed || !history.prepared,
      };
    } finally {
      checkpoint?.dispose();
      loaded.doc.destroy();
    }
  } catch (error) {
    check();
    const code = parseInvokeError(error).code;
    if (code === "CONTENT_NOT_FOUND") return { contentId, cacheId, status: "deleted" };
    if (code === "COLLABORATION_WRITE_REQUIRED") return { contentId, cacheId, status: "shared" };
    throw error;
  }
}

export class LocalContentPreparation {
  private after = 0;
  private cacheAfter = "";
  private recoveryAfter = "";
  private discoveryAfter = "";
  private context = "";
  private stopped = false;
  private busy = false;
  private idleDelay = 1000;
  private readonly changedIds = new Set<number>();
  private readonly failures = new Map<number, { retryAt: number; delay: number }>();

  changed(contentId: number) {
    this.changedIds.add(contentId);
    this.failures.delete(contentId);
    this.idleDelay = 1000;
  }
  get nextDelay() {
    return this.busy ? 1000 : this.idleDelay;
  }
  private task?: Promise<ContentPreparationResult[]>;

  stop() {
    this.stopped = true;
  }

  flush(context: ContentWriteContext, checkScope?: () => void) {
    if (this.task) return this.task;
    const check = () => {
      if (this.stopped) throw new Error("CONTENT_SESSION_CHANGED: 正文后台准备已停止");
      assertContentWriteContext(context);
      checkScope?.();
    };
    const task = (async () => {
      check();
      const key = JSON.stringify(context);
      if (this.context !== key) {
        if (this.context) this.changedIds.clear();
        this.context = key;
        this.failures.clear();
        this.discoveryAfter = "";
        this.after = 0;
        this.cacheAfter = "";
        this.recoveryAfter = "";
      }
      const results: ContentPreparationResult[] = [];
      const prepare = async (id: number, entry?: tauri.LocalCachePreparationEntry) => {
        check();
        const last = this.failures.get(id);
        if (last && Date.now() < last.retryAt) return;
        const trace: PreparationTrace = { step: "read" };
        try {
          const result = await prepareLocalContent(id, context, check, entry, false, trace);
          results.push(result);
          if (result.status === "pending" || (result.status === "prepared" && result.pending)) {
            const delay = Math.min(30_000, (last?.delay ?? 1000) * 2);
            this.failures.set(id, { delay, retryAt: Date.now() + delay });
          } else this.failures.delete(id);
          return result;
        } catch (error) {
          check();
          const delay = Math.min(60_000, (last?.delay ?? 2500) * 2);
          this.failures.set(id, { delay, retryAt: Date.now() + delay });
          results.push({
            contentId: id,
            ...(entry ? { cacheId: entry.cacheId } : {}),
            status: "failed",
            trace,
            retryMs: delay,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      // 已保存的正文可能只缺历史前缀证明，不一定还在任一待处理分页里。
      const attempted = new Set<number>();
      for (const id of [...this.changedIds]) {
        if (attempted.size >= 4) break;
        if ((this.failures.get(id)?.retryAt ?? 0) > Date.now()) continue;
        attempted.add(id);
        this.changedIds.delete(id);
        try {
          await prepare(id);
        } finally {
          if (this.changedIds.has(id)) this.failures.delete(id);
          else if (this.failures.has(id)) this.changedIds.add(id);
        }
      }
      const indexed = await indexCacheRecoveryPage(
        new NativeCacheRecovery(),
        this.discoveryAfter,
        4,
        check
      );
      this.discoveryAfter = indexed.hasMore ? indexed.after : "";
      const page = await tauri.readContentPreparationPage(context, {
        after: this.after,
        pendingOnly: true,
        limit: 4,
      });
      check();
      const cachePage = await tauri.readLocalCachePreparationPage(context, {
        after: this.cacheAfter,
        limit: 4,
      });
      check();
      const recoveryPage = await tauri.readLocalRecoveryPreparationPage(context, {
        after: this.recoveryAfter,
        limit: 4,
      });
      check();
      for (const id of page.contentIds) if (!attempted.has(id)) await prepare(id);
      const prepared = new Set(
        results.filter(result => result.status !== "failed").map(result => result.cacheId)
      );
      for (const entry of [...cachePage.entries, ...recoveryPage.entries]) {
        check();
        if (prepared.has(entry.cacheId)) continue;
        if (await prepare(entry.contentId, entry)) prepared.add(entry.cacheId);
      }
      this.after = page.hasMore ? page.after : 0;
      this.cacheAfter = cachePage.hasMore ? cachePage.after : "";
      this.recoveryAfter = recoveryPage.hasMore ? recoveryPage.after : "";
      this.busy = Boolean(
        this.changedIds.size ||
        this.after ||
        this.cacheAfter ||
        this.recoveryAfter ||
        this.discoveryAfter
      );
      if (results.some(result => result.status === "prepared" && !result.pending))
        this.idleDelay = 1000;
      else if (!this.busy) this.idleDelay = Math.min(15_000, this.idleDelay * 2);
      return results;
    })().finally(() => {
      this.task = undefined;
    });
    this.task = task;
    return task;
  }
}
