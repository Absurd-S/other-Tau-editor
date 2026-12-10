import settledEvent from "@tau/db-schema/src/replication/replica-event-settled.sql?raw";
import type Database from "better-sqlite3";
import { readReplicaAppliedVector } from "@tau/db-schema/replication";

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
