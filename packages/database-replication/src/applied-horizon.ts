import settledEvent from "@tau/db-schema/src/replication/replica-event-settled.sql?raw";
import type Database from "better-sqlite3";
import { readReplicaAppliedVector } from "@tau/db-schema/replication";

// 沿 (actor,sequence) 直接定位下一个来源。
export const replicaEventActors = `WITH RECURSIVE sources(actor) AS (
  SELECT min(actor) FROM replica_events
  UNION ALL SELECT (SELECT min(actor) FROM replica_events WHERE actor>sources.actor)
  FROM sources WHERE actor IS NOT NULL
)`;

export async function readCompletePageHorizon(
  db: Database.Database,
  revision: bigint,
  read: (sql: string) => Promise<readonly Record<string, unknown>[] | undefined>
): Promise<ReturnType<typeof readReplicaAppliedHorizon> | undefined> {
  // 原生端同一水位核对每份回执与连续性。分页副本独立查来源和两端，不再逐事件分组。
  const groups = await read(`SELECT e.actor,min(e.sequence) AS first,max(e.sequence) AS last,
    count(*) AS entries,count(DISTINCT e.sequence) AS sequences,
    sum(CASE WHEN e.equivocated=0 AND a.status='applied' AND typeof(e.sequence)='integer'
      THEN 1 ELSE 0 END) AS accepted,
    (SELECT revision FROM replica_state WHERE id='main') AS revision
    FROM replica_events e LEFT JOIN replica_applications a ON a.event_id=e.id
    GROUP BY e.actor ORDER BY e.actor`);
  if (!groups?.length) return;
  const applied: Record<string, string> = Object.create(null);
  const bounds = db
    .prepare(`${replicaEventActors}
    SELECT actor,
      (SELECT min(sequence) FROM replica_events e WHERE e.actor=s.actor) AS first,
      (SELECT max(sequence) FROM replica_events e WHERE e.actor=s.actor) AS last
    FROM sources s WHERE actor IS NOT NULL ORDER BY actor`)
    .safeIntegers(true);
  let index = 0;
  for (const row of bounds.iterate() as Iterable<{ actor: string; first: bigint; last: bigint }>) {
    const group = groups[index++];
    if (
      !group ||
      group.actor !== row.actor ||
      group.revision !== revision ||
      group.first !== 1n ||
      group.first !== row.first ||
      group.last !== row.last ||
      group.entries !== row.last ||
      group.sequences !== row.last ||
      group.accepted !== row.last
    )
      return;
    applied[row.actor] = row.last.toString();
  }
  if (index === groups.length)
    return { applied: readReplicaAppliedVector(applied), complete: true };
}

/** 只有连续的已应用事件或具备确定性约束裁决的事件可以推进水位。 */
export function readReplicaAppliedHorizon(
  db: Database.Database,
  covered: Readonly<Record<string, string>> = {},
  appendedActors?: ReadonlySet<string>,
  incomplete = false
): { readonly applied: Readonly<Record<string, string>>; readonly complete: boolean } {
  const applied: Record<string, string> = Object.assign(
    Object.create(null),
    readReplicaAppliedVector(covered)
  );
  const blocked = new Set<string>();
  let complete = true;
  const select = `SELECT e.actor,e.sequence,e.equivocated,${settledEvent} AS settled
    FROM replica_events e LEFT JOIN replica_applications a ON a.event_id=e.id`;
  function* records() {
    if (appendedActors) {
      const tail = db
        .prepare(`${select} WHERE e.actor=? AND e.sequence>? ORDER BY e.sequence`)
        .safeIntegers(true);
      const actors = new Set(appendedActors);
      if (incomplete) {
        // 旧前缀以后的缺口可能已经补齐，不能让其他来源的一次成功覆盖它。
        const pending = db.prepare(
          "SELECT 1 FROM replica_events WHERE actor=? AND sequence>? LIMIT 1"
        );
        for (const [actor, floor] of Object.entries(applied))
          if (!actors.has(actor) && pending.get(actor, BigInt(floor))) actors.add(actor);
      }
      const disputed = db.prepare(
        "SELECT 1 FROM replica_events WHERE equivocated=1 AND +actor=? LIMIT 1"
      );
      for (const actor of actors) {
        for (const row of tail.iterate(actor, BigInt(applied[actor] ?? "0"))) {
          yield row;
          if (!blocked.has(actor)) continue;
          // 首个未结算事件已阻止推进。尾部任一分叉仍须撤销整个来源的水位。
          if (disputed.get(actor)) applied[actor] = "0";
          break;
        }
      }
    } else yield* db.prepare(`${select} ORDER BY e.actor,e.sequence`).safeIntegers(true).iterate();
  }
  for (const row of records() as Iterable<{
    actor: string;
    sequence: bigint;
    equivocated: bigint;
    settled: bigint | null;
  }>) {
    if (row.equivocated !== 0n) {
      applied[row.actor] = "0";
      blocked.add(row.actor);
      complete = false;
      continue;
    }
    const floor = BigInt(applied[row.actor] ?? "0");
    if (row.sequence <= floor) {
      if (row.settled !== 1n) {
        applied[row.actor] = (row.sequence - 1n).toString();
        blocked.add(row.actor);
        complete = false;
      }
      continue;
    }
    if (
      blocked.has(row.actor) ||
      row.sequence !== floor + 1n ||
      row.settled !== 1n ||
      row.equivocated !== 0n
    ) {
      blocked.add(row.actor);
      complete = false;
      if (!Object.hasOwn(applied, row.actor)) applied[row.actor] = "0";
    } else applied[row.actor] = row.sequence.toString();
  }
  return { applied, complete };
}
