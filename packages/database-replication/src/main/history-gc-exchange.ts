import {
  canonicalJson,
  decodeReplicaEvent,
  encodeReplicaEvent,
  readReplicaPublicationFrame,
  wrapReplicaPublicationFrame,
  replicaEventId,
  referenceKey,
  replicaVectorCovers,
  type ReplicaEvent,
  type FieldValue,
  readObject,
  valueReferences,
  type LogicalRow,
} from "@tau/db-schema/replication";
import { decodeReplicaFactGcMark, type ReplicaFactGcMark } from "../fact-gc-mark";
import { inspectReplicaHistoryGc } from "./history-gc-participant";
import {
  restoreReplicaHistoryGcAncestors,
  hydrateReplicaHistoryGcPayloads,
  type observeReplicaHistoryGc,
} from "./history-gc";
import type { CapturedRow, NativeScalar } from "../driver";
import { replicaFieldReferencesTarget } from "../retention-roots";
import {
  verifyReplicaFactGcAuthorization,
  type ReplicaFactGcAuthorization,
} from "../fact-gc-control";
import type { ReplicaStore } from "../store";
import type { ReplicaPeerView } from "../peers";
import { bytesHash } from "../objects";
import { encodeUtf8 } from "../bytes";
import { replicaCollectionGcPhase, replicaLocalFactGcPlans } from "../resource-gc-fence";

type Local = Parameters<typeof observeReplicaHistoryGc>[2];
const invalid = (): never => {
  throw new Error("REPLICA_HISTORY_GC_ADMISSION: 回收事实不属于核准批次，原输入保留");
};
type Permission = ReturnType<typeof verifyReplicaFactGcAuthorization>;
export interface ReplicaHistoryGcPublication {
  readonly handler: "history-payload@1";
  readonly authorization: ReplicaFactGcAuthorization;
  readonly frame: Uint8Array;
}
function publication(
  authorization: ReplicaFactGcAuthorization,
  frame: Uint8Array
): ReplicaHistoryGcPublication {
  return { handler: "history-payload@1", authorization, frame };
}
function validateEvent(
  store: ReplicaStore,
  permission: Pick<Permission, "mark" | "issuer">,
  event: ReplicaEvent
) {
  const { mark, issuer } = permission;
  if (
    mark.handler !== "history-payload@1" ||
    mark.scope.profile !== store.profile.hash ||
    event.source !== mark.scope.source ||
    event.epoch !== mark.scope.epoch ||
    event.profile !== mark.scope.profile ||
    event.actor !== issuer ||
    event.id !== replicaEventId(issuer, String(BigInt(mark.horizon[issuer] ?? "0") + 1n)) ||
    event.mutations.length !== mark.entries.length
  )
    return invalid();
  const table = store.profile.tables.find(table => table.name === "content_history_versions"),
    payload = table?.fields.find(field => field.codec === "history-payload@1"),
    retired = table?.fields.find(
      field => field.columns.length === 1 && field.columns[0] === "retired"
    );
  if (!table || !payload || !retired) return invalid();
  const allowed = new Map(mark.entries.map(entry => [referenceKey(entry.original.row), entry]));
  for (const mutation of event.mutations) {
    const entry = allowed.get(referenceKey(mutation.row));
    if (
      mutation.kind !== "update" ||
      mutation.row.table !== table.name ||
      !entry?.guards ||
      !allowed.delete(referenceKey(mutation.row))
    )
      return invalid();
    const before = store.logicalRow(mutation.row);
    if (!before || before.deleted || !mutation.fields[payload.id] || !mutation.fields[retired.id])
      return invalid();
    for (const [id, value] of Object.entries(mutation.fields)) {
      const definition = table.fields.find(field => field.id === id);
      if (!definition) return invalid();
      const sql = (input: FieldValue) =>
        definition.codec ? store.codecs[definition.codec]!.toSql(input) : input;
      if (id === payload.id) {
        if (
          canonicalJson(sql(value)) !==
          canonicalJson([{ kind: "null" }, { kind: "text", value: "raw" }])
        )
          return invalid();
      } else if (id === retired.id) {
        if (
          canonicalJson(value) !==
          canonicalJson({ kind: "values", values: [{ kind: "integer", value: "1" }] })
        )
          return invalid();
      } else if (bytesHash(encodeUtf8(canonicalJson(sql(value)))) !== entry.guards[id])
        return invalid();
    }
  }
  if (allowed.size) return invalid();
}
function frameFor(store: ReplicaStore, event: ReplicaEvent) {
  if (
    store.driver.db
      .prepare("SELECT 1 FROM replica_publication_pending WHERE event_id=?")
      .get(event.id)
  )
    throw new Error("REPLICA_HISTORY_GC_PUBLICATION_BLOCKED: 发布前提未封口，回收事务回滚");
  const group = store.driver.db
    .prepare(
      "SELECT p.manifest FROM replica_publication_members m JOIN replica_publications p ON p.id=m.publication_id WHERE m.event_id=?"
    )
    .pluck()
    .get(event.id);
  const raw = encodeReplicaEvent(event);
  if (group === undefined) return raw;
  if (typeof group !== "string") return invalid();
  const frame = wrapReplicaPublicationFrame(raw, group),
    publication = readReplicaPublicationFrame(frame, store.profile, store.limits);
  if (
    !publication ||
    publication.group.events.length !== 1 ||
    publication.group.events[0] !== event.id
  )
    return invalid();
  return frame;
}

/** 只读点查已提交回收；普通事件占用该序号时不能再执行这份计划。 */
export function committedReplicaHistoryGc(store: ReplicaStore, plan: Uint8Array, issuer: string) {
  const { mark } = decodeReplicaFactGcMark(plan, { ...store.configuration, id: bytesHash(plan) });
  if (issuer !== store.configuration.actor) return invalid();
  const eventId = replicaEventId(issuer, String(BigInt(mark.horizon[issuer] ?? "0") + 1n));
  const existing = store.driver.db
    .prepare("SELECT payload,equivocated FROM replica_events WHERE id=?")
    .get(eventId) as { payload: Uint8Array; equivocated: number | bigint } | undefined;
  if (!existing) return;
  if (Number(existing.equivocated)) return invalid();
  const event = decodeReplicaEvent(existing.payload, store.profile, store.limits);
  try {
    validateEvent(store, { mark, issuer }, event);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("REPLICA_HISTORY_GC_ADMISSION:")) return;
    throw error;
  }
  return frameFor(store, event);
}

/** 旧批次的原件仍由共同见证读取；摘要分叉不猜测，当前计划提供本次依据。 */
export function replicaHistoryGcOriginals(store: ReplicaStore, plan?: Uint8Array) {
  const originals = new Map<string, ReplicaFactGcMark["entries"][number]>(),
    ambiguous = new Set<string>();
  for (const retained of replicaLocalFactGcPlans(store.driver.db, store.configuration)) {
    const { mark } = decodeReplicaFactGcMark(retained.bytes, {
      ...store.configuration,
      id: retained.id,
    });
    if (mark.handler !== "history-payload@1") continue;
    for (const entry of mark.entries) {
      const previous = originals.get(entry.id);
      if (previous && previous.payload !== entry.payload) ambiguous.add(entry.id);
      else originals.set(entry.id, entry);
    }
  }
  for (const id of ambiguous) originals.delete(id);
  if (plan) {
    const { mark } = decodeReplicaFactGcMark(plan, { ...store.configuration, id: bytesHash(plan) });
    if (mark.handler !== "history-payload@1") return invalid();
    for (const entry of mark.entries) originals.set(entry.id, entry);
  }
  return [...originals.values()];
}

/** 新分支公开前点查所需祖先；普通热回执不扫描全部历史或全部旧计划。 */
export function prepareReplicaHistoryGcApply(
  store: ReplicaStore,
  changes: readonly CapturedRow[],
  rows: readonly LogicalRow[]
): undefined {
  const table = store.profile.tables.find(table =>
    table.fields.some(field => field.codec === "history-payload@1")
  );
  if (!table) return;
  const { db } = store.driver,
    read = db.prepare(
      "SELECT id,previous_id,target_id,checkpoint,state FROM content_history_versions WHERE id=?"
    ),
    planned = new Map<string, Record<string, NativeScalar | undefined>>(),
    roots = new Set<string>();
  for (const change of changes) {
    if (change.table !== table.name || change.operation === "delete") continue;
    const index = table.columns.findIndex(column => column.name === "id"),
      id = change.newValues[index] ?? change.oldValues[index];
    if (typeof id !== "string") throw new Error("REPLICA_HISTORY_GC_INVALID");
    const current = read.get(id) as Record<string, NativeScalar> | undefined,
      value: Record<string, NativeScalar | undefined> = {};
    for (const name of ["id", "previous_id", "target_id", "checkpoint", "state"]) {
      const at = table.columns.findIndex(column => column.name === name);
      value[name] = change.newValues[at] === undefined ? current?.[name] : change.newValues[at];
    }
    if (
      value.state === null &&
      current?.state instanceof Uint8Array &&
      !store.resourceCollectionHeld()
    )
      throw new Error(
        "REPLICA_HISTORY_GC_ADMISSION_REQUIRED: 回收事实须经所属控制轮次接纳，原输入保留"
      );
    planned.set(id, value);
    if (value.state instanceof Uint8Array) roots.add(id);
  }
  const changed = new Set(
      changes.filter(change => change.operation !== "delete").map(change => change.table)
    ),
    references = new Map(
      store.profile.tables
        .filter(
          candidate =>
            candidate.name !== table.name &&
            candidate.name !== "content_history_retirements" &&
            changed.has(candidate.name)
        )
        .map(
          candidate =>
            [
              candidate.name,
              candidate.fields.filter(field => replicaFieldReferencesTarget(field, table.name)),
            ] as const
        )
        .filter(([, fields]) => fields.length)
    );
  if (references.size) {
    const pending = new Map(
      rows.filter(row => row.ref.table === table.name).map(row => [referenceKey(row.ref), row])
    );
    const identity = table.fields.find(
      field => field.columns.length === 1 && field.columns[0] === "id"
    );
    if (!identity) throw new Error("REPLICA_HISTORY_GC_INVALID");
    for (const row of rows) {
      if (row.deleted) continue;
      for (const field of references.get(row.ref.table) ?? []) {
        const value = row.fields[field.id]?.value;
        if (!value) continue;
        for (const { target } of valueReferences(value)) {
          if (target.table !== table.name) continue;
          const version = pending.get(referenceKey(target)) ?? store.logicalRow(target),
            id = version?.fields[identity.id]?.value;
          if (!version || version.deleted || id?.kind !== "values" || id.values[0]?.kind !== "text")
            throw new Error("REPLICA_HISTORY_GC_ORIGINAL_UNAVAILABLE");
          roots.add(id.values[0].value);
        }
      }
    }
  }
  if (!roots.size) return;
  const needed = new Set<string>(),
    visited = new Set<string>(),
    active = new Set<string>(),
    stack = [...roots].map(id => ({ id, exit: false }));
  while (stack.length) {
    const item = stack.pop()!;
    if (item.exit) {
      active.delete(item.id);
      visited.add(item.id);
      continue;
    }
    if (active.has(item.id)) throw new Error("REPLICA_HISTORY_GC_INVALID");
    if (visited.has(item.id)) continue;
    const value =
      planned.get(item.id) ?? (read.get(item.id) as Record<string, NativeScalar> | undefined);
    if (!value) throw new Error("REPLICA_HISTORY_GC_ORIGINAL_UNAVAILABLE");
    if (value.state === null) {
      const current = read.get(item.id) as { state: NativeScalar } | undefined;
      if (planned.has(item.id) && current?.state !== null && !store.resourceCollectionHeld())
        throw new Error(
          "REPLICA_HISTORY_GC_ADMISSION_REQUIRED: 新依赖与回收事实须共同接纳，原输入保留"
        );
      needed.add(item.id);
    }
    active.add(item.id);
    stack.push({ id: item.id, exit: true });
    for (const next of [
      Number(value.checkpoint) === 1 ? null : value.previous_id,
      value.target_id,
    ]) {
      if (next === null) continue;
      if (typeof next !== "string" || !next) throw new Error("REPLICA_HISTORY_GC_INVALID");
      stack.push({ id: next, exit: false });
    }
  }
  if (!needed.size) return;
  const result = hydrateReplicaHistoryGcPayloads(store, needed, replicaHistoryGcOriginals(store));
  if (result.pending.length) throw new Error("REPLICA_HISTORY_GC_ORIGINAL_UNAVAILABLE");
}

/** 可重试身份由共同水位的下一事件确定；仅提交整批核准NULL及退役位更新。 */
export function executeReplicaHistoryGc(
  store: ReplicaStore,
  authorization: ReplicaFactGcAuthorization,
  peers: ReplicaPeerView,
  schemaRevision: number,
  local?: Local
) {
  const permission = verifyReplicaFactGcAuthorization(authorization, store.configuration, peers),
    { mark, issuer } = permission;
  if (issuer !== store.configuration.actor || mark.scope.schemaRevision !== schemaRevision)
    return invalid();
  const eventId = replicaEventId(issuer, String(BigInt(mark.horizon[issuer] ?? "0") + 1n));
  const existing = store.driver.db
    .prepare("SELECT payload,equivocated FROM replica_events WHERE id=?")
    .get(eventId) as { payload: Uint8Array; equivocated: number | bigint } | undefined;
  if (existing) {
    if (Number(existing.equivocated)) return invalid();
    const event = decodeReplicaEvent(existing.payload, store.profile, store.limits);
    validateEvent(store, permission, event);
    const frame = frameFor(store, event);
    return { event: event.id, frame, publication: publication(authorization, frame) };
  }
  const stamp = store.driver.stamp(),
    inspected = inspectReplicaHistoryGc(store, authorization.plan, schemaRevision, local);
  if (
    inspected.phase !== "held" ||
    !inspected.ready ||
    !replicaVectorCovers(mark.horizon, inspected.position.applied)
  )
    return invalid();
  let frame: Uint8Array | undefined;
  store.write(
    db => {
      if (store.driver.stamp() !== stamp) return invalid();
      const update = db.prepare(
        "UPDATE content_history_versions SET state=NULL,payload_codec='raw',retired=1 WHERE id=? AND state IS NOT NULL"
      );
      for (const entry of mark.entries) if (update.run(entry.id).changes !== 1) return invalid();
    },
    event => {
      if (!event) return invalid();
      validateEvent(store, permission, event);
      frame = frameFor(store, event);
    }
  );
  if (!frame) return invalid();
  return { event: eventId, frame, publication: publication(authorization, frame) };
}

/** 通用传输仅接收由所属声明处理器重新核准的本机耐久事件。 */
export function admitReplicaHistoryGcPublication(store: ReplicaStore, raw: unknown): Uint8Array {
  try {
    const input = readObject(raw);
    if (input.handler !== "history-payload@1" || !(input.frame instanceof Uint8Array))
      return invalid();
    const authorization = input.authorization as ReplicaFactGcAuthorization,
      permission = verifyReplicaFactGcAuthorization(authorization, store.configuration);
    if (
      permission.issuer !== store.configuration.actor ||
      replicaCollectionGcPhase(store, permission.id) !== "held"
    )
      return invalid();
    const parsed = readReplicaPublicationFrame(input.frame, store.profile, store.limits),
      event = parsed?.event ?? decodeReplicaEvent(input.frame, store.profile, store.limits);
    validateEvent(store, permission, event);
    const original = store.driver.db
      .prepare("SELECT payload,equivocated FROM replica_events WHERE id=?")
      .get(event.id) as { payload: Uint8Array; equivocated: number | bigint } | undefined;
    if (
      !original ||
      Number(original.equivocated) ||
      bytesHash(original.payload) !== bytesHash(encodeReplicaEvent(event)) ||
      bytesHash(frameFor(store, event)) !== bytesHash(input.frame)
    )
      return invalid();
    return Uint8Array.from(input.frame);
  } catch {
    return invalid();
  }
}

/** 在所属规划副本中一并接纳与水合；外层短CAS提交后才公开效果。 */
export async function acceptReplicaHistoryGc(
  store: ReplicaStore,
  authorization: ReplicaFactGcAuthorization,
  frame: Uint8Array,
  schemaRevision: number,
  local?: Local,
  originals?: ReplicaFactGcMark["entries"]
) {
  const contribution = local && { complete: local.complete, versions: [...local.versions] };
  const permission = verifyReplicaFactGcAuthorization(authorization, store.configuration);
  if (
    permission.mark.scope.schemaRevision !== schemaRevision ||
    permission.mark.scope.profile !== store.profile.hash
  )
    return invalid();
  const publication = readReplicaPublicationFrame(frame, store.profile, store.limits),
    event = publication?.event ?? decodeReplicaEvent(frame, store.profile, store.limits);
  if (
    publication &&
    (publication.group.events.length !== 1 || publication.group.events[0] !== event.id)
  )
    return invalid();
  validateEvent(store, permission, event);
  if (
    inspectReplicaHistoryGc(store, authorization.plan, schemaRevision, contribution).phase !==
    "held"
  )
    return invalid();
  const status = await store.receive(Uint8Array.from(frame));
  if (status !== "known") return invalid();
  return store.deferEffects(() => {
    store.reconcile();
    const inspection = inspectReplicaHistoryGc(
      store,
      authorization.plan,
      schemaRevision,
      contribution
    );
    const restored = restoreReplicaHistoryGcAncestors(
      store,
      schemaRevision,
      originals ?? permission.mark.entries,
      contribution && {
        complete: contribution.complete,
        versions: [...contribution.versions, ...inspection.needed],
      }
    );
    if (restored.pending.length) throw new Error("REPLICA_HISTORY_GC_ORIGINAL_UNAVAILABLE");
    return { event: event.id, restored: restored.restored };
  });
}
