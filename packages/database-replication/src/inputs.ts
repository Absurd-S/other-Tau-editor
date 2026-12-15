import { readPacket } from "./packet-storage";
import { Buffer } from "./bytes";
import type Database from "better-sqlite3";
import { decodeReplicaEvent, valueReferences } from "@tau/db-schema/replication";
import type {
  ReplicaDecodeLimits,
  ReplicaEvent,
  EventOutcome,
  ReplicationProfile,
  RowReference,
} from "@tau/db-schema/replication";
import type { EventWindowSelection, PublicationTail, TailReader } from "./event-window";

interface StoredEvent {
  payload: Buffer;
  equivocated: bigint;
}

function waitingRemainsBlocked(
  db: Database.Database,
  pending: readonly ReplicaEvent[],
  retainWaiting: ((event: string) => boolean) | undefined
): boolean {
  if (
    !retainWaiting ||
    db.prepare("SELECT 1 FROM replica_applications WHERE status='conflict' LIMIT 1").get() ||
    db.prepare("SELECT 1 FROM replica_publication_disputes LIMIT 1").get()
  )
    return false;
  const selected = new Set(pending.map(event => event.id));
  const waiting = db
    .prepare("SELECT detail FROM replica_applications WHERE status='waiting'")
    .all() as { detail: string }[];
  if (!waiting.length) return false;
  const applied = db.prepare(
    "SELECT 1 FROM replica_applications WHERE event_id=? AND status='applied'"
  );
  for (const row of waiting) {
    const outcome = JSON.parse(row.detail) as EventOutcome;
    // 只补写本机回执时没有新事件，仍可沿用已证明缺片的发布组等待结果。
    if (!pending.length && outcome.reason !== "publication-dependency") return false;
    if (!retainWaiting(outcome.event)) return false;
    const dependencies = outcome.dependencies;
    // 本机准备条件可能已在宿主改变，不能仅用网络事件证明它仍然阻塞。
    if (
      !dependencies?.length ||
      dependencies.some(
        id => !id.includes("#") || id.startsWith("local-preparation:") || selected.has(id)
      ) ||
      dependencies.every(id => applied.get(id))
    )
      return false;
  }
  const ids = JSON.stringify([...selected]);
  // 新清单把既有等待成员纳入同一组时，旧回执与单元边界都需要重新规划。
  return !db
    .prepare(
      "SELECT 1 FROM replica_publication_members m JOIN json_each(?) j ON j.value=m.event_id JOIN replica_publication_members sibling ON sibling.publication_id=m.publication_id JOIN replica_events e ON e.id=sibling.event_id WHERE sibling.event_id NOT IN(SELECT value FROM json_each(?)) LIMIT 1"
    )
    .get(ids, ids);
}

/** 追加必须证明旧结果不变；新输入触及等待依据、迟到或冲突时仍完整重算。 */
export function readReplicaInputs(
  db: Database.Database,
  profile: ReplicationProfile,
  limits: ReplicaDecodeLimits,
  selectWindow?: (pending: readonly ReplicaEvent[]) => EventWindowSelection | undefined,
  forceFull = false,
  retainWaiting?: (event: string) => boolean,
  decode: (bytes: Uint8Array) => ReplicaEvent = bytes => decodeReplicaEvent(bytes, profile, limits),
  beforeFull?: (reason: string) => void,
  late?: TailReader & { tail: PublicationTail }
) {
  // 已决定完整重放时只读取一次全部原件，避免同时保有待接纳输入的第二份解码结果。
  const allEvents = (reason: string) => {
    beforeFull?.(reason);
    const decoded: ReplicaEvent[] = [],
      quarantined: string[] = [];
    for (const row of db
      .prepare("SELECT payload,equivocated FROM replica_events")
      .iterate() as Iterable<StoredEvent>) {
      const event = decode(readPacket(db, row.payload));
      decoded.push(event);
      if (row.equivocated) quarantined.push(event.id);
    }
    return {
      decoded,
      quarantined,
      incremental: false,
      knownApplied: new Set<string>(),
      window: undefined,
    };
  };
  if (forceFull) return allEvents("forced-replay");
  const pending = db
    .prepare(
      "SELECT payload,equivocated FROM replica_events WHERE id IN(SELECT event_id FROM replica_inbox WHERE status='received' AND event_id IS NOT NULL)"
    )
    .all() as StoredEvent[];
  let decoded = pending.map(row => decode(readPacket(db, row.payload)));
  const count = db.prepare("SELECT count(*) FROM replica_events").pluck().get() as bigint;
  const evaluated = db.prepare("SELECT count(*) FROM replica_applications").pluck().get() as bigint;
  const complete = count === evaluated + BigInt(pending.length),
    uncontested = !db.prepare("SELECT 1 FROM replica_events WHERE equivocated=1 LIMIT 1").get();
  const settled =
    complete &&
    uncontested &&
    !db
      .prepare("SELECT 1 FROM replica_applications WHERE status IN('waiting','conflict') LIMIT 1")
      .get();
  let incremental = complete && uncontested;
  // 缺片等待尚未产生物化结果。补齐时若整段仍晚于已应用前缀，可连同等待者按原组重算。
  const retryTail =
    incremental &&
    !settled &&
    decoded.length > 0 &&
    retainWaiting &&
    !db.prepare("SELECT 1 FROM replica_applications WHERE status='conflict' LIMIT 1").get() &&
    !db.prepare("SELECT 1 FROM replica_publication_disputes LIMIT 1").get() &&
    db
      .prepare(`SELECT 1 FROM replica_inbox i JOIN replica_publication_members m ON m.event_id=i.event_id
      JOIN replica_publication_members sibling ON sibling.publication_id=m.publication_id
      JOIN replica_applications a ON a.event_id=sibling.event_id
      WHERE i.status='received' AND a.status='waiting' LIMIT 1`)
      .get();
  if (retryTail) {
    const waiting = db
      .prepare(`SELECT e.payload,a.detail FROM replica_events e
      JOIN replica_applications a ON a.event_id=e.id WHERE a.status='waiting'`)
      .all() as { payload: Buffer; detail: string }[];
    for (const row of waiting) {
      const outcome = JSON.parse(row.detail) as EventOutcome;
      if (outcome.reason !== "publication-dependency" || !retainWaiting(outcome.event))
        return allEvents("waiting-dependency");
      decoded.push(decode(readPacket(db, row.payload)));
    }
  }
  let highClock = 0n;
  if (incremental && decoded.length) {
    const prefix = retryTail ? " AND a.status='applied'" : "";
    const clock =
      (db
        .prepare(
          `SELECT lamport FROM replica_events AS e WHERE EXISTS(SELECT 1 FROM replica_applications AS a WHERE a.event_id=e.id${prefix}) ORDER BY lamport DESC LIMIT 1`
        )
        .pluck()
        .get() as bigint | undefined) ?? 0n;
    highClock = clock;
    const sequence = db
      .prepare(
        `SELECT sequence FROM replica_events AS e WHERE actor=? AND EXISTS(SELECT 1 FROM replica_applications AS a WHERE a.event_id=e.id${prefix}) ORDER BY sequence DESC LIMIT 1`
      )
      .pluck();
    const high = new Map<string, bigint>();
    for (const event of decoded) {
      if (!high.has(event.actor))
        high.set(event.actor, (sequence.get(event.actor) as bigint | undefined) ?? 0n);
      if (BigInt(event.clock) <= clock || BigInt(event.sequence) <= (high.get(event.actor) ?? 0n))
        incremental = false;
    }
  }
  if (incremental && !settled && !retryTail)
    incremental = waitingRemainsBlocked(db, decoded, retainWaiting);
  let window = !incremental && settled ? selectWindow?.(decoded) : undefined;
  const selection =
    !incremental && !window && late && retainWaiting && (settled || retryTail)
      ? latePublication(db, decoded, highClock, late)
      : undefined;
  if (selection === "waiting") incremental = true;
  else if (typeof selection === "string") return allEvents(selection);
  else if (selection) window = selection;
  if (!incremental && !window)
    return allEvents(
      !complete
        ? "incomplete-ledger"
        : !uncontested
          ? "equivocation"
          : !settled
            ? "waiting-dependency"
            : "outside-window"
    );
  if (window) decoded = [...window.events];
  const knownApplied = new Set<string>();
  if (incremental || window) {
    const selected = new Set(decoded.map(event => event.id));
    const dependencies = new Map<string, bigint>();
    let clock = 0n;
    const add = (id: string) => {
      if ((dependencies.get(id) ?? clock) >= clock) dependencies.set(id, clock);
    };
    const reference = (ref: RowReference) => {
      if (ref.birth !== "keyed") add(ref.birth);
    };
    for (const event of decoded) {
      clock = BigInt(event.clock);
      for (const dependency of event.dependencies) add(dependency);
      for (const mutation of event.mutations) {
        reference(mutation.row);
        if (mutation.kind === "restore") {
          if (mutation.previous) reference(mutation.previous);
          if (mutation.deletedBy) add(mutation.deletedBy);
        }
        if (mutation.kind !== "delete")
          for (const field of Object.values(mutation.fields))
            for (const item of valueReferences(field)) reference(item.target);
      }
    }
    // 普通追加只需确认原件存在并已应用。迟到窗口还须逐条核对时钟。
    const clocks = !!selection || (!!window && !window.sparse);
    const status = db.prepare(
      `SELECT a.event_id AS id${clocks ? ",e.lamport" : ""}
       FROM json_each(?) d CROSS JOIN replica_applications a ON a.event_id=d.value
       CROSS JOIN replica_events e ON e.id=a.event_id WHERE a.status='applied'`
    );
    const ids = [...dependencies.keys()].filter(id => !selected.has(id));
    for (let offset = 0; offset < ids.length; offset += 256) {
      const rows = status.all(JSON.stringify(ids.slice(offset, offset + 256))) as {
        id: string;
        lamport: bigint;
      }[];
      for (const row of rows) {
        const dependentClock = dependencies.get(row.id);
        if (dependentClock === undefined || selected.has(row.id))
          throw new Error("复制依赖地址无效");
        if (selection && row.lamport >= dependentClock) return allEvents("dependency-clock");
        if (!window || window.sparse || row.lamport <= window.beforeClock) knownApplied.add(row.id);
      }
    }
  }
  const quarantined = pending.flatMap((row, index) =>
    row.equivocated && decoded[index] ? [decoded[index].id] : []
  );
  return { decoded, quarantined, incremental, knownApplied, window };
}

// 迟到的成员仍须符合来源的前后时钟。发布组按最后一个成员参与排序。
function latePublication(
  db: Database.Database,
  pending: readonly ReplicaEvent[],
  high: bigint,
  reader: TailReader & { tail: PublicationTail }
) {
  if (!pending.length || pending.length > 128) return "late-budget";
  if (db.prepare("SELECT 1 FROM replica_publication_disputes LIMIT 1").get())
    return "publication-disputed";
  const byId = new Map(pending.map(event => [event.id, event]));
  const members =
    db.prepare(`SELECT sibling.event_id id,e.lamport FROM replica_publication_members m
    JOIN replica_publication_members sibling ON sibling.publication_id=m.publication_id
    LEFT JOIN replica_events e ON e.id=sibling.event_id WHERE m.event_id=? LIMIT 129`);
  const invalid = db.prepare(`SELECT 1 FROM replica_events WHERE actor=? AND
    ((sequence<? AND lamport>=?) OR (sequence>? AND lamport<=?)) LIMIT 1`);
  let cut = high + 1n,
    firstIndependent = high + 1n,
    missing = 0;
  for (const event of pending) {
    const clock = BigInt(event.clock),
      sequence = BigInt(event.sequence);
    if (invalid.get(event.actor, sequence, clock, sequence, clock)) return "actor-clock";
    const group = members.all(event.id) as { id: string; lamport: bigint | null }[];
    if (group.length > 128 || group.some(m => m.lamport !== null && !byId.has(m.id)))
      return "late-group";
    if (group.some(m => m.lamport === null)) {
      missing++;
      continue;
    }
    const rank = group.reduce(
      (last, m) => (m.lamport !== null && m.lamport > last ? m.lamport : last),
      clock
    );
    if (rank <= high) {
      const kind = reader.policy(event);
      if (kind === "independent" && group.length <= 1) {
        if (clock < firstIndependent) firstIndependent = clock;
      } else if (kind !== "update" && kind !== "edit") return "late-policy";
      if (rank < cut) cut = rank;
    }
  }
  if (missing) return missing === pending.length ? "waiting" : "late-group";
  return reader.tail.select(db, pending, cut, firstIndependent, reader);
}
