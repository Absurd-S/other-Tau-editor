import * as Y from "yjs";
import { createHash, randomUUID } from "node:crypto";
import { isUint8Array } from "node:util/types";
import {
  applyNodeDocumentUpdate,
  validateNodeDocument,
  CollaborationError,
  NODE_DOCUMENT_MAX_BYTES,
  type PreparedScopedContentUpdate,
  ScopedContentConflictError,
  DocumentWriteQueue,
  NODE_DOCUMENT_VERSION,
  readDocumentIdentity,
  NodeTree,
  type DocumentHistoryWrite,
} from "@tau/collaboration";
import type { RuntimeSession } from "./types";
import { localContentHistoryId } from "./session-identity";
import { reportContentSaveIssue, reportContentSaveComplete } from "./persistence-diagnostics";

export interface NodeSessionJournal {
  /** 持有、增量和可选回执按顺序在同一事务内同步提交。 */
  commitUpdate(
    sessionId: string,
    update: Uint8Array,
    retainCandidate: () => void,
    writeReceipt?: () => void,
    history?: { documentId: string; write: DocumentHistoryWrite }
  ): void;
  commitReceipt(writeReceipt: () => void): void;
  compactIfNeeded(sessionId: string, doc: Y.Doc, force: boolean): boolean;
}

interface NodeSessionDrafts {
  confirmDocumentDrafts(
    documentId: string,
    baselineId: string,
    epoch: number,
    includes: (state: Uint8Array) => boolean
  ): void;
  confirmInputDrafts(
    documentId: string,
    baselineId: string,
    epoch: number,
    read: (node: string, field: string) => string | undefined
  ): void;
}

type HistoryMetadata = Pick<
  DocumentHistoryWrite,
  "operationId" | "actor" | "kind" | "target" | "targetVersion"
>;
const revisionOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const equal = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** 校验期间可能收到服务器增量；必须针对最新基线重验，再同步落盘与应用。 */
export class NodeSessionUpdates {
  private readonly queue = new DocumentWriteQueue(32 * 1024 * 1024, 16);
  private readonly authorityOrigins = new WeakMap<RuntimeSession, unknown>();
  constructor(
    private readonly journal: NodeSessionJournal,
    private readonly drafts?: NodeSessionDrafts,
    private readonly prepareCandidate?: (
      session: RuntimeSession,
      state: Uint8Array,
      check: () => void
    ) => Promise<Uint8Array | null>
  ) {}

  isApplyingAuthoritativeState(session: RuntimeSession, origin: unknown): boolean {
    return this.authorityOrigins.has(session) && this.authorityOrigins.get(session) === origin;
  }

  confirmDrafts(doc: Y.Doc, documentId: string): void {
    if (!this.drafts || doc.getMap("meta").get("version") !== NODE_DOCUMENT_VERSION) return;
    this.drafts.confirmDocumentDrafts(
      documentId,
      String(doc.getMap("meta").get("baselineId")),
      Number(doc.getMap("meta").get("epoch")),
      bytes => {
        const copy = new Y.Doc({ gc: false });
        try {
          Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
          const before = Y.encodeStateAsUpdate(copy);
          Y.applyUpdate(copy, bytes);
          return (
            !copy.store.pendingStructs &&
            !copy.store.pendingDs &&
            equal(before, Y.encodeStateAsUpdate(copy))
          );
        } catch {
          return false;
        } finally {
          copy.destroy();
        }
      }
    );
    const tree = new NodeTree(doc);
    try {
      this.drafts.confirmInputDrafts(
        documentId,
        String(doc.getMap("meta").get("baselineId")),
        Number(doc.getMap("meta").get("epoch")),
        (node, field) => {
          if (
            !tree.nodes.has(node) ||
            tree.isDeleted(node) ||
            !tree.contract(node)?.textFields.includes(field)
          )
            return undefined;
          const value = tree.fields(node).get(field);
          return value instanceof Y.Text ? value.toString() : undefined;
        }
      );
    } finally {
      tree.dispose();
    }
  }

  apply(
    session: RuntimeSession,
    update:
      | Uint8Array
      | {
          bytes: number;
          build: () => Promise<Uint8Array | PreparedScopedContentUpdate | null>;
          commit?: (candidate: Y.Doc) => void;
          authoritative?: true;
          history?: HistoryMetadata | false;
        },
    assertWritable: () => void,
    onAccepted?: () => void,
    historyMetadata?: HistoryMetadata
  ): Promise<void> {
    // SQLite 返回的 Buffer 可能来自不同的 JS 上下文，不能靠 instanceof 区分更新与候选。
    const binary = isUint8Array(update);
    const scoped = binary ? undefined : update;
    const raw = binary ? new Uint8Array(update) : undefined;
    const size = raw?.byteLength ?? (scoped ? scoped.bytes : 0);
    const started = performance.now();
    let stage = "delta.queue",
      attempts = 0,
      journalSaved = false;
    const failed = (error: unknown): never => {
      if (error instanceof ScopedContentConflictError) throw error;
      reportContentSaveIssue(session, stage, error, {
        bytes: size,
        attempts,
        journalSaved,
        elapsedMs: Math.round(performance.now() - started),
      });
      throw error;
    };
    try {
      return this.queue
        .run(session.info.id, size, async () => {
          for (let attempt = 0; attempt < 3; attempt++) {
            attempts = attempt + 1;
            stage = "delta.validate";
            assertWritable();
            const meta = session.doc.getMap("meta");
            if (meta.get("version") !== NODE_DOCUMENT_VERSION)
              throw new Error("正文协议已变化，请重新打开");
            const identity = readDocumentIdentity(session.doc);
            const observed = session.doc;
            let transactions = 0;
            const changed = () => {
              transactions++;
            };
            observed.on("beforeTransaction", changed);
            let prepared: PreparedScopedContentUpdate | undefined;
            let candidate: Y.Doc | undefined;
            let committed = false;
            try {
              const before = Y.encodeStateVector(observed),
                baseline = Y.encodeStateAsUpdate(observed);
              let checkedTransactions = transactions;
              const stateUnchanged = () => {
                if (session.doc !== observed || observed.isDestroyed) return false;
                if (checkedTransactions === transactions) return true;
                if (!equal(baseline, Y.encodeStateAsUpdate(observed))) return false;
                checkedTransactions = transactions;
                return true;
              };
              const built = scoped ? await scoped.build() : raw;
              if (!built) return;
              const isDelta = isUint8Array(built);
              if (!isDelta) prepared = built;
              const bytes = isDelta ? built : built.update;
              if (scoped) {
                assertWritable();
                if (!stateUnchanged()) continue;
              }
              let accepted: Uint8Array | undefined = prepared?.acceptedUpdate;
              if (prepared) {
                if (!bytes.byteLength || bytes.byteLength > NODE_DOCUMENT_MAX_BYTES)
                  throw new CollaborationError("INVALID_UPDATE", "更新容量无效", 400);
                candidate = prepared.candidate;
                await validateNodeDocument(candidate, identity, observed, {
                  allowLocalResources: session.info.mode === "local",
                });
              } else {
                candidate = await applyNodeDocumentUpdate(
                  observed,
                  bytes,
                  identity,
                  { allowLocalResources: session.info.mode === "local" },
                  update => {
                    accepted = update;
                  }
                );
              }
              if (this.prepareCandidate && !scoped?.authoritative) {
                const normalized = await this.prepareCandidate(
                  session,
                  Y.encodeStateAsUpdate(candidate),
                  assertWritable
                );
                if (normalized) {
                  const original = candidate;
                  candidate = await applyNodeDocumentUpdate(original, normalized, identity, {
                    allowLocalResources: session.info.mode === "local",
                  });
                  if (original !== prepared?.candidate) original.destroy();
                  accepted = Y.encodeStateAsUpdate(candidate, before);
                }
              }
              assertWritable();
              if (!stateUnchanged()) continue;
              const candidateState = Y.encodeStateAsUpdate(candidate);
              if (equal(baseline, candidateState)) {
                stage = "delta.journal";
                session.retainNodeState?.(candidate);
                if (
                  this.journal.compactIfNeeded(
                    session.info.id,
                    session.doc,
                    session.cacheWriteFailed ?? false
                  )
                ) {
                  session.cacheWriteFailed = false;
                  session.dirty = false;
                }
                const retained = candidate;
                if (scoped?.commit) this.journal.commitReceipt(() => scoped.commit?.(retained));
                journalSaved = true;
                stage = "delta.confirm";
                this.confirmDrafts(session.doc, session.info.id);
                committed = true;
                return;
              }
              const delta = Y.encodeStateAsUpdate(candidate, before);
              const metadata = scoped?.history ??
                historyMetadata ?? {
                  operationId: randomUUID(),
                  actor: { actorId: "local", actorName: "本机" },
                };
              const documentId =
                session.info.mode === "local"
                  ? localContentHistoryId(session.info.source)
                  : undefined;
              const history =
                documentId && metadata !== false
                  ? {
                      documentId,
                      write: {
                        ...metadata,
                        previousRevision: revisionOf(baseline),
                        revision: revisionOf(candidateState),
                        update: accepted ?? delta,
                        before: () => baseline,
                        after: () => candidateState,
                      },
                    }
                  : undefined;
              stage = "delta.journal";
              const retained = candidate;
              this.journal.commitUpdate(
                session.info.id,
                delta,
                () => session.retainNodeState?.(retained),
                scoped?.commit ? () => scoped.commit?.(retained) : undefined,
                history
              );
              journalSaved = true;
              onAccepted?.();
              stage = "delta.apply";
              if (scoped?.authoritative) {
                // 协作连接已从服务接收该变更，不要把回执恢复变成普通编辑回传。
                const origin = session.provider ?? "server-persisted";
                this.authorityOrigins.set(session, origin);
                try {
                  Y.applyUpdate(session.doc, delta, origin);
                } finally {
                  this.authorityOrigins.delete(session);
                }
              } else Y.applyUpdate(session.doc, delta, "renderer-persisted");
              stage = "delta.confirm";
              this.confirmDrafts(session.doc, session.info.id);
              committed = true;
              return;
            } finally {
              prepared?.release(committed);
              if (candidate !== prepared?.candidate) candidate?.destroy();
              observed.off("beforeTransaction", changed);
            }
          }
          throw new Error("正文持续变化，编辑尚未确认保存，请重试");
        })
        .then(() => {
          reportContentSaveComplete(session, {
            path: "delta",
            changed: false,
            selectedBlocks: 0,
            writtenBlocks: 0,
            elapsedMs: Math.round(performance.now() - started),
            bytes: size,
            attempts,
          });
        }, failed);
    } catch (error) {
      return failed(error);
    }
  }
}
