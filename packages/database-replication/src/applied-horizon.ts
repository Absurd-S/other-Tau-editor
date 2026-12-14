import settledEvent from "@tau/db-schema/src/replication/replica-event-settled.sql?raw";
import type Database from "better-sqlite3";
import { readReplicaAppliedVector } from "@tau/db-schema/replication";

// 原生连接检查每份回执，分页副本独立核对每个来源的连续序号。任何缺口或冲突仍逐条裁决。
export async function readCompletePageHorizon(
  db: Database.Database,
  revision: bigint,
  read: (sql: string) => Promise<readonly Record<string, unknown>[] | undefined>
): Promise<ReturnType<typeof readReplicaAppliedHorizon> | undefined> {
  const proof = await read(`SELECT count(*) AS total,
    sum(CASE WHEN e.equivocated=0 AND a.status='applied' AND typeof(e.sequence)='integer'
      THEN 1 ELSE 0 END) AS accepted,
    (SELECT revision FROM replica_state WHERE id='main') AS revision
    FROM replica_events e LEFT JOIN replica_applications a ON a.event_id=e.id`);
  const row = proof?.[0];
  if (
    proof?.length !== 1 ||
    !row ||
    row.revision !== revision ||
    typeof row.total !== "bigint" ||
    row.total <= 0n ||
    row.accepted !== row.total
  )
    return;
  const applied: Record<string, string> = Object.create(null);
  let total = 0n;
  const rows = db
    .prepare(
      `SELECT actor,min(sequence) AS first,max(sequence) AS last,count(*) AS entries,
       count(DISTINCT sequence) AS sequences FROM replica_events GROUP BY actor`
    )
    .safeIntegers(true);
  for (const group of rows.iterate() as Iterable<{
    actor: string;
    first: bigint;
    last: bigint;
    entries: bigint;
    sequences: bigint;
  }>) {
    if (group.first !== 1n || group.entries !== group.last || group.sequences !== group.last)
      return;
    applied[group.actor] = group.last.toString();
    total += group.entries;
  }
  if (total === row.total) return { applied: readReplicaAppliedVector(applied), complete: true };
}

/** 只有连续的已应用事件或具备确定性约束裁决的事件可以推进水位。 */
export function readReplicaAppliedHorizon(
  db: Database.Database,
  covered: Readonly<Record<string, string>> = {}
): { readonly applied: Readonly<Record<string, string>>; readonly complete: boolean } {
  const applied: Record<string, string> = Object.assign(
    Object.create(null),
    readReplicaAppliedVector(covered)
  );
  const blocked = new Set<string>();
  let complete = true;
  const rows = db
    .prepare(
      `SELECT e.actor,e.sequence,e.equivocated,${settledEvent} AS settled FROM replica_events e LEFT JOIN replica_applications a ON a.event_id=e.id ORDER BY e.actor,e.sequence`
    )
    .safeIntegers(true);
  for (const row of rows.iterate() as Iterable<{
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
