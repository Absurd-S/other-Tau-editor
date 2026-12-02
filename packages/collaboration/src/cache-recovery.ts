import * as Y from "yjs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  readRecoveryHeader,
  RECOVERY_HEADER_BYTES,
  RECOVERY_PART_BYTES,
} from "@tau/db-schema/recovery";
import type { CollaborationSession } from "./protocol";
import { NODE_DOCUMENT_MAX_BYTES, validateNodeDocument } from "./node-document";
import { readDocumentIdentity } from "./document-version";
import { NodeTree } from "./node-tree";
import { recoverCacheInput } from "./cache-recovery-input";

export interface CacheRecoveryMaterial {
  id: string;
  batchId: string;
  table: string;
  source: string;
  reason: string;
  bytes: number;
  parts: number;
}
export interface CacheRecoveryBatch {
  id: string;
  scope?: "document" | "workspace";
  scopeId?: string;
  witness?: CacheRecoveryMaterial;
}
export interface CacheRecoveryPage<T> {
  entries: T[];
  after: string;
  hasMore: boolean;
}
export interface CacheRecoveryAdoption {
  id: string;
  batchId: string;
  hash: string;
  state: Uint8Array;
  records: readonly string[];
  paths?: ReadonlyMap<string, string>;
}
export interface CacheRecoveryPort {
  batches(
    cacheId: string,
    sourceKey: string,
    after: string
  ): Promise<CacheRecoveryPage<CacheRecoveryBatch>>;
  materials(
    batchId: string,
    after: string,
    table: string
  ): Promise<CacheRecoveryPage<CacheRecoveryMaterial>>;
  setting(batchId: string, key: string): Promise<CacheRecoveryMaterial | undefined>;
  inputSequence(
    cacheId: string,
    baselineId: string,
    epoch: number,
    view: string,
    node: string,
    field: string
  ): Promise<string | undefined>;
  parts(material: CacheRecoveryMaterial, after: number): Promise<readonly Uint8Array[]>;
  adoptions(
    cacheId: string,
    sourceKey: string,
    baselineId: string,
    epoch: number
  ): AsyncIterable<CacheRecoveryAdoption>;
}
export interface CacheRecoveryAdoptionWrite {
  id: string;
  batchId: string;
  sourceKey: string;
  baselineId: string;
  epoch: number;
  records: string[];
}
export interface CacheRecoveryPlan {
  state: Uint8Array;
  paths: ReadonlyMap<string, string>;
  adoption?: CacheRecoveryAdoptionWrite;
  recoveredInput: boolean;
  pending: boolean;
}
type Value = null | string | bigint | number | Uint8Array;
type Row = Record<string, Value>;
const digest = (bytes: Uint8Array) => bytesToHex(sha256(bytes));
function invalid(message: string): never {
  throw new CacheRecoveryMaterialError(message);
}
function decode<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof CacheRecoveryMaterialError) throw error;
    return invalid("缓存恢复材料不可解释");
  }
}
async function validate(
  doc: Y.Doc,
  identity: ReturnType<typeof readDocumentIdentity>,
  previous: Y.Doc | undefined,
  local: boolean
) {
  try {
    await validateNodeDocument(doc, identity, previous, { allowLocalResources: local });
  } catch {
    invalid("缓存恢复文档不符合协议");
  }
}
export class CacheRecoveryMaterialError extends Error {}

export function cacheRecoverySourceKey(info: CollaborationSession): string {
  const source = info.source;
  if (info.mode !== "local") return JSON.stringify(["shared", info.serverUrl, null, info.id, null]);
  return JSON.stringify([
    info.mode ?? "shared",
    info.mode === "local" ? "" : info.serverUrl,
    source?.librarySourceId ?? null,
    source?.contentDocumentId ?? info.id,
    source?.contentCreatedAt ?? null,
  ]);
}

const fields: Record<string, ReadonlySet<string>> = {
  sessions: new Set(["id", "metadata", "state", "state_hash"]),
  updates: new Set(["id", "document_id", "state", "hash"]),
  document_drafts: new Set([
    "workspace_id",
    "document_id",
    "baseline_id",
    "epoch",
    "state",
    "digest",
  ]),
  input_drafts: new Set([
    "workspace_id",
    "document_id",
    "baseline_id",
    "epoch",
    "view_id",
    "node_id",
    "field",
    "value",
    "sequence",
    "applied",
  ]),
  settings: new Set(["key", "value"]),
};

/** 未解释的旧列只流式校验原件，不把整个原行载入内存。 */
export async function readCacheRecoveryMaterial(
  port: Pick<CacheRecoveryPort, "parts">,
  material: CacheRecoveryMaterial,
  check: () => void,
  selected?: ReadonlySet<string>
): Promise<Row> {
  if (
    !Number.isSafeInteger(material.bytes) ||
    material.bytes < 12 ||
    !Number.isSafeInteger(material.parts) ||
    material.parts !== Math.ceil(material.bytes / RECOVERY_PART_BYTES)
  )
    invalid("缓存恢复材料长度无效");
  const wanted = selected ?? fields[material.table];
  if (!wanted) invalid("缓存恢复材料类型尚未接管");
  const hash = sha256.create();
  let prefix = new Uint8Array(),
    position = 0,
    index = 0,
    parsed: ReturnType<typeof readRecoveryHeader>;
  let columns: { name: string; storage: string; start: number; bytes: Uint8Array }[] = [];
  const collect = (chunk: Uint8Array, start: number) => {
    for (const column of columns) {
      const from = Math.max(start, column.start),
        to = Math.min(start + chunk.length, column.start + column.bytes.length);
      if (to > from)
        column.bytes.set(chunk.subarray(from - start, to - start), from - column.start);
    }
  };
  while (index < material.parts) {
    check();
    const page = await port.parts(material, index);
    check();
    if (!page.length || page.length > 16) invalid("缓存恢复分页没有前进");
    for (const chunk of page) {
      if (
        index >= material.parts ||
        !(chunk instanceof Uint8Array) ||
        chunk.length !== Math.min(RECOVERY_PART_BYTES, material.bytes - position)
      )
        invalid("缓存恢复材料分片不连续");
      hash.update(chunk);
      if (!parsed) {
        const next = new Uint8Array(prefix.length + chunk.length);
        next.set(prefix);
        next.set(chunk, prefix.length);
        prefix = next;
        parsed = decode(() => readRecoveryHeader(prefix));
        if (!parsed && prefix.length > RECOVERY_HEADER_BYTES + 12)
          invalid("缓存恢复材料头超出预算");
        if (parsed) {
          let offset = parsed.offset;
          const header = parsed.header;
          if (
            header.source !== material.source ||
            header.component !== material.batchId ||
            header.table !== material.table ||
            header.reason !== material.reason
          )
            invalid("缓存恢复材料归属不符");
          columns = header.columns.flatMap(column => {
            const start = offset;
            offset += column.bytes;
            if (!Number.isSafeInteger(offset)) invalid("缓存恢复材料列长度溢出");
            if (!wanted.has(column.name)) return [];
            const limit =
              material.table === "settings" && column.name === "value"
                ? 6 * NODE_DOCUMENT_MAX_BYTES + 2048
                : ["state", "value", "metadata"].includes(column.name)
                  ? NODE_DOCUMENT_MAX_BYTES
                  : 1024 * 1024;
            if (column.bytes > limit) invalid("缓存恢复字段超过其合法容量");
            return [
              {
                name: column.name,
                storage: column.storage,
                start,
                bytes: new Uint8Array(column.bytes),
              },
            ];
          });
          if (offset !== material.bytes) invalid("缓存恢复材料列长度不符");
          collect(prefix, 0);
          prefix = new Uint8Array();
        }
      } else collect(chunk, position);
      position += chunk.length;
      index++;
    }
  }
  if (!parsed || position !== material.bytes || bytesToHex(hash.digest()) !== material.id)
    invalid("缓存恢复材料摘要不符");
  const encoding = parsed.header.encoding;
  return decode(() =>
    Object.fromEntries(
      columns.map(column => {
        const bytes = column.bytes;
        const value: Value =
          column.storage === "null"
            ? null
            : column.storage === "integer"
              ? new DataView(bytes.buffer).getBigInt64(0, false)
              : column.storage === "real"
                ? new DataView(bytes.buffer).getFloat64(0, false)
                : column.storage === "text"
                  ? new TextDecoder(encoding, { fatal: true }).decode(bytes)
                  : bytes;
        return [column.name, value];
      })
    )
  );
}
const text = (row: Row, key: string): string =>
  typeof row[key] === "string" ? row[key] : invalid("缓存恢复字段不是文本");
const bytes = (row: Row, key: string): Uint8Array =>
  row[key] instanceof Uint8Array ? row[key] : invalid("缓存恢复字段不是字节");
const integer = (row: Row, key: string): bigint =>
  typeof row[key] === "bigint" ? row[key] : invalid("缓存恢复字段不是整数");
const equalIdentity = (left: ReturnType<typeof readDocumentIdentity>, right: typeof left) =>
  left.documentId === right.documentId &&
  left.baselineId === right.baselineId &&
  left.epoch === right.epoch;
const sourceInputKey = (view: string, node: string, field: string) =>
  "input-base:" + digest(new TextEncoder().encode(JSON.stringify([view, node, field])));

function ownsWorkspace(metadata: CollaborationSession, workspace: string) {
  const owner = metadata.mode === "local" ? metadata.source?.databaseName : metadata.serverUrl;
  if (typeof owner !== "string") return false;
  return metadata.mode === "local"
    ? owner.replace(/\.db$/, "") === workspace.replace(/\.db$/, "")
    : owner === workspace;
}
function matchesRecoveryScope(batch: CacheRecoveryBatch, metadata: CollaborationSession) {
  if (batch.scope !== "workspace") return true;
  const workspaces: unknown = decode(() => JSON.parse(batch.scopeId ?? "null"));
  if (
    !Array.isArray(workspaces) ||
    !workspaces.length ||
    workspaces.some(value => typeof value !== "string")
  )
    invalid("工作区恢复范围不可解释");
  return workspaces.some(workspace => ownsWorkspace(metadata, workspace));
}

/** 后继原稿的序号依据随原件保留，活动表退出不能使旧稿重新生效。 */
async function inputHeads(
  options: Parameters<typeof prepareCacheRecoveries>[0],
  sourceKey: string,
  identity: ReturnType<typeof readDocumentIdentity>
) {
  const { port, info, check } = options,
    heads = new Map<string, bigint>();
  let after = "";
  for (;;) {
    const page = await port.batches(info.id, sourceKey, after);
    check();
    if (page.hasMore && page.after === after) invalid("缓存恢复批次游标没有前进");
    for (const batch of page.entries) {
      const witness = new Y.Doc({ gc: false });
      try {
        const material =
          batch.witness ?? (await port.materials(batch.id, "", "sessions")).entries[0];
        check();
        if (!material) continue;
        if (material.table !== "sessions" || material.batchId !== batch.id)
          invalid("原稿依据归属不符");
        const row = await readCacheRecoveryMaterial(port, material, check);
        const metadata = decode(() => JSON.parse(text(row, "metadata"))) as CollaborationSession;
        if (
          !metadata ||
          metadata.id !== text(row, "id") ||
          cacheRecoverySourceKey(metadata) !== sourceKey ||
          !matchesRecoveryScope(batch, metadata)
        )
          continue;
        if (
          info.mode === "local" &&
          (!metadata.source?.librarySourceId ||
            !metadata.source.contentDocumentId ||
            !Number.isSafeInteger(metadata.source.contentCreatedAt))
        )
          continue;
        const state = bytes(row, "state"),
          hash = digest(state);
        if (
          row.state_hash !== hash &&
          (!options.trustedState || digest(options.trustedState) !== hash)
        )
          continue;
        decode(() => Y.applyUpdate(witness, state));
        if (
          !equalIdentity(
            decode(() => readDocumentIdentity(witness)),
            identity
          )
        )
          continue;
        let cursor = "";
        for (;;) {
          const inputs = await port.materials(batch.id, cursor, "input_drafts");
          check();
          if (inputs.hasMore && inputs.after === cursor) invalid("原稿序号游标没有前进");
          for (const material of inputs.entries) {
            if (material.table !== "input_drafts" || material.batchId !== batch.id)
              invalid("原稿序号归属不符");
            const row = await readCacheRecoveryMaterial(port, material, check);
            if (
              text(row, "document_id") !== metadata.id ||
              text(row, "baseline_id") !== identity.baselineId ||
              integer(row, "epoch") !== BigInt(identity.epoch)
            )
              continue;
            if (batch.scope === "workspace" && !ownsWorkspace(metadata, text(row, "workspace_id")))
              continue;
            const sequence = integer(row, "sequence"),
              applied = integer(row, "applied");
            if (sequence < 1n || (applied !== 0n && applied !== 1n)) continue;
            const key = sourceInputKey(
              text(row, "view_id"),
              text(row, "node_id"),
              text(row, "field")
            );
            if (sequence > (heads.get(key) ?? 0n)) heads.set(key, sequence);
          }
          cursor = inputs.after;
          if (!inputs.hasMore) break;
        }
      } catch (error) {
        if (!(error instanceof CacheRecoveryMaterialError)) throw error;
      } finally {
        witness.destroy();
      }
    }
    after = page.after;
    if (!page.hasMore) break;
  }
  return heads;
}

/** 只形成候选，持久提交和向原文档应用增量由宿主写入协调器完成。 */
export async function* prepareCacheRecoveries(options: {
  port: CacheRecoveryPort;
  info: CollaborationSession;
  doc: Y.Doc;
  trustedState?: Uint8Array;
  paths?: ReadonlyMap<string, string>;
  check(): void;
  canRecoverInput?(): boolean;
}): AsyncGenerator<CacheRecoveryPlan> {
  const { port, info, doc, check } = options;
  if (info.role !== "owner" && info.role !== "editor") return;
  const sourceKey = cacheRecoverySourceKey(info),
    identity = readDocumentIdentity(doc);
  const mayRecoverInput = options.canRecoverInput?.() !== false;
  const heads = mayRecoverInput
    ? await inputHeads(options, sourceKey, identity)
    : new Map<string, bigint>();
  const consumed = new Set<string>(),
    blocked = new Set<string>(),
    knownPaths = new Map(options.paths);
  const known = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(known, Y.encodeStateAsUpdate(doc));
    for await (const entry of port.adoptions(
      info.id,
      sourceKey,
      identity.baselineId,
      identity.epoch
    )) {
      check();
      const recovered = new Y.Doc({ gc: false });
      try {
        if (digest(entry.state) !== entry.hash) invalid("缓存恢复回执原件损坏");
        decode(() => Y.applyUpdate(recovered, entry.state));
        await validate(recovered, identity, undefined, info.mode === "local");
        check();
        for (const [key, path] of entry.paths ?? []) {
          if (knownPaths.has(key) && knownPaths.get(key) !== path)
            invalid("缓存恢复回执资源路径冲突");
        }
        Y.applyUpdate(known, entry.state);
        for (const [key, path] of entry.paths ?? []) knownPaths.set(key, path);
        for (const record of entry.records) consumed.add(record);
      } catch (error) {
        if (!(error instanceof CacheRecoveryMaterialError)) throw error;
        blocked.add(entry.batchId);
      } finally {
        recovered.destroy();
      }
    }
    let after = "";
    do {
      const page = await port.batches(info.id, sourceKey, after);
      check();
      if (page.hasMore && page.after === after) invalid("缓存恢复批次游标没有前进");
      for (const batch of page.entries) {
        if (blocked.has(batch.id)) continue;
        try {
          const tableRows = async function* (table: string) {
            let cursor = "";
            do {
              const page = await port.materials(batch.id, cursor, table);
              check();
              if (page.hasMore && page.after === cursor) invalid("缓存恢复记录游标没有前进");
              for (const material of page.entries) {
                if (material.table !== table || material.batchId !== batch.id)
                  invalid("缓存恢复记录归属不符");
                if (consumed.has(material.id) && table !== "sessions" && table !== "updates")
                  continue;
                yield { material, row: await readCacheRecoveryMaterial(port, material, check) };
              }
              cursor = page.after;
              if (!page.hasMore) break;
            } while (true);
          };
          let session: { material: CacheRecoveryMaterial; row: Row } | undefined;
          if (batch.witness) {
            if (batch.witness.table !== "sessions" || batch.witness.batchId !== batch.id)
              invalid("缓存恢复会话依据归属无效");
            session = {
              material: batch.witness,
              row: await readCacheRecoveryMaterial(port, batch.witness, check),
            };
          } else {
            for await (const row of tableRows("sessions")) {
              session = row;
              break;
            }
          }
          if (!session) continue;
          const sessionRow = session.row;
          const metadata = decode(() =>
            JSON.parse(text(sessionRow, "metadata"))
          ) as CollaborationSession & { resourcePaths?: Record<string, unknown> };
          if (!metadata || typeof metadata !== "object" || metadata.id !== text(session.row, "id"))
            invalid("缓存恢复会话身份无效");
          if (
            info.mode === "local" &&
            (!metadata.source?.librarySourceId ||
              !metadata.source.contentDocumentId ||
              !Number.isSafeInteger(metadata.source.contentCreatedAt))
          )
            continue;
          if (
            cacheRecoverySourceKey(metadata) !== sourceKey ||
            !matchesRecoveryScope(batch, metadata)
          )
            continue;
          const candidate = new Y.Doc({ gc: false }),
            original = new Y.Doc({ gc: false }),
            archived = new Y.Doc({ gc: false });
          const records: string[] = [],
            paths = new Map(knownPaths);
          let pending = false,
            recoveredInput = false;
          try {
            const snapshot = bytes(session.row, "state"),
              hash = digest(snapshot);
            if (
              session.row.state_hash !== hash &&
              (!options.trustedState || digest(options.trustedState) !== hash)
            )
              continue;
            decode(() => Y.applyUpdate(original, snapshot));
            if (
              !equalIdentity(
                decode(() => readDocumentIdentity(original)),
                identity
              )
            )
              continue;
            for await (const entry of tableRows("updates")) {
              if (text(entry.row, "document_id") !== metadata.id) {
                if (batch.scope === "workspace") continue;
                invalid("原缓存增量归属不符");
              }
              const update = bytes(entry.row, "state");
              if (text(entry.row, "hash") !== digest(update)) invalid("原缓存增量摘要不符");
              decode(() => Y.applyUpdate(original, update));
              records.push(entry.material.id);
            }
            Y.applyUpdate(archived, Y.encodeStateAsUpdate(original));
            Y.applyUpdate(original, Y.encodeStateAsUpdate(known));
            if (original.store.pendingStructs || original.store.pendingDs)
              invalid("原缓存增量缺少先行材料");
            await validate(original, identity, undefined, info.mode === "local");
            check();
            Y.applyUpdate(candidate, Y.encodeStateAsUpdate(known));
            Y.applyUpdate(candidate, Y.encodeStateAsUpdate(original));
            records.push(session.material.id);
            for (const [key, value] of Object.entries(metadata.resourcePaths ?? {})) {
              if (typeof value !== "string" || (paths.has(key) && paths.get(key) !== value))
                invalid("恢复资源路径与当前资料不一致");
              paths.set(key, value);
            }
            for await (const entry of tableRows("document_drafts")) {
              if (batch.scope === "workspace" && text(entry.row, "document_id") !== metadata.id)
                continue;
              if (
                text(entry.row, "document_id") !== metadata.id ||
                text(entry.row, "baseline_id") !== identity.baselineId ||
                integer(entry.row, "epoch") !== BigInt(identity.epoch)
              ) {
                pending = true;
                continue;
              }
              if (
                batch.scope === "workspace" &&
                !ownsWorkspace(metadata, text(entry.row, "workspace_id"))
              ) {
                pending = true;
                continue;
              }
              const state = bytes(entry.row, "state");
              if (text(entry.row, "digest") !== digest(state)) {
                pending = true;
                continue;
              }
              const draft = new Y.Doc({ gc: false });
              try {
                decode(() => Y.applyUpdate(draft, state));
                if (
                  !equalIdentity(
                    decode(() => readDocumentIdentity(draft)),
                    identity
                  ) ||
                  draft.store.pendingStructs ||
                  draft.store.pendingDs
                ) {
                  pending = true;
                  continue;
                }
                await validate(draft, identity, undefined, info.mode === "local");
                Y.applyUpdate(candidate, state);
                Y.applyUpdate(archived, state);
                records.push(entry.material.id);
              } finally {
                draft.destroy();
              }
            }
            const tree = new NodeTree(candidate);
            try {
              for await (const entry of tableRows("input_drafts")) {
                if (batch.scope === "workspace" && text(entry.row, "document_id") !== metadata.id)
                  continue;
                if (integer(entry.row, "applied") !== 0n) continue;
                if (
                  batch.scope === "workspace" &&
                  !ownsWorkspace(metadata, text(entry.row, "workspace_id"))
                ) {
                  pending = true;
                  continue;
                }
                if (!mayRecoverInput || options.canRecoverInput?.() === false) {
                  pending = true;
                  continue;
                }
                if (
                  text(entry.row, "document_id") !== metadata.id ||
                  text(entry.row, "baseline_id") !== identity.baselineId ||
                  integer(entry.row, "epoch") !== BigInt(identity.epoch)
                ) {
                  pending = true;
                  continue;
                }
                const node = text(entry.row, "node_id"),
                  field = text(entry.row, "field"),
                  value = text(entry.row, "value");
                if (
                  (heads.get(sourceInputKey(text(entry.row, "view_id"), node, field)) ?? 0n) >
                  integer(entry.row, "sequence")
                ) {
                  pending = true;
                  continue;
                }
                const sequence = await port.inputSequence(
                  metadata.id,
                  identity.baselineId,
                  identity.epoch,
                  text(entry.row, "view_id"),
                  node,
                  field
                );
                check();
                if (
                  sequence !== undefined &&
                  decode(() => BigInt(sequence)) > integer(entry.row, "sequence")
                ) {
                  pending = true;
                  continue;
                }
                if (
                  !tree.nodes.has(node) ||
                  tree.isDeleted(node) ||
                  !tree.contract(node)?.textFields.includes(field)
                ) {
                  pending = true;
                  continue;
                }
                const target = tree.textField(node, field),
                  current = target.toString();
                if (current === value) {
                  records.push(entry.material.id);
                  continue;
                }
                const key = sourceInputKey(text(entry.row, "view_id"), node, field);
                const base = await port.setting(batch.id, key);
                check();
                if (!base) {
                  pending = true;
                  continue;
                }
                const baseRow = await readCacheRecoveryMaterial(port, base, check);
                if (text(baseRow, "key") !== key) invalid("源码输入基准归属不符");
                const saved = decode(() => JSON.parse(text(baseRow, "value"))) as {
                  sequence?: number;
                  value?: string;
                };
                if (options.canRecoverInput?.() === false) {
                  pending = true;
                  continue;
                }
                if (
                  !Number.isSafeInteger(saved.sequence) ||
                  BigInt(saved.sequence as number) !== integer(entry.row, "sequence") ||
                  typeof saved.value !== "string" ||
                  saved.value !== current
                ) {
                  pending = true;
                  continue;
                }
                if (
                  !recoverCacheInput({
                    candidate,
                    archived,
                    sourceKey,
                    input: [
                      identity.documentId,
                      identity.baselineId,
                      String(identity.epoch),
                      text(entry.row, "view_id"),
                      integer(entry.row, "sequence").toString(),
                    ],
                    node,
                    field,
                    base: saved.value,
                    value,
                  })
                ) {
                  pending = true;
                  continue;
                }
                records.push(entry.material.id, base.id);
                recoveredInput = true;
              }
            } finally {
              tree.dispose();
            }
            await validate(candidate, identity, doc, info.mode === "local");
            check();
            const state = Y.encodeStateAsUpdate(candidate),
              unique = [...new Set(records)].filter(id => !consumed.has(id)).sort();
            const id = digest(
              new TextEncoder().encode(
                JSON.stringify([batch.id, sourceKey, identity.baselineId, identity.epoch, unique])
              )
            );
            if (unique.length)
              yield {
                state,
                paths,
                pending,
                recoveredInput,
                adoption: {
                  id,
                  batchId: batch.id,
                  sourceKey,
                  baselineId: identity.baselineId,
                  epoch: identity.epoch,
                  records: unique,
                },
              };
            Y.applyUpdate(known, state);
            for (const [key, path] of paths) knownPaths.set(key, path);
          } finally {
            candidate.destroy();
            original.destroy();
            archived.destroy();
          }
        } catch (error) {
          if (!(error instanceof CacheRecoveryMaterialError)) throw error;
        }
      }
      after = page.after;
      if (!page.hasMore) break;
    } while (true);
    const state = Y.encodeStateAsUpdate(known);
    if (digest(state) !== digest(Y.encodeStateAsUpdate(doc)))
      yield { state, paths: knownPaths, pending: blocked.size > 0, recoveredInput: false };
  } finally {
    known.destroy();
  }
}
