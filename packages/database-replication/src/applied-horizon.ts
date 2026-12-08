import type Database from "better-sqlite3";
import { readReplicaAppliedVector } from "@tau/db-schema/replication";

/** 仅连续、已提交应用的前缀可越过；收到字节或更大序号不能填补缺口。 */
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
  const rows = db.prepare(
    "SELECT e.actor,e.sequence,e.equivocated,a.status FROM replica_events e LEFT JOIN replica_applications a ON a.event_id=e.id ORDER BY e.actor,e.sequence"
  );
  for (const row of rows.iterate() as Iterable<{
    actor: string;
    sequence: bigint;
    equivocated: bigint;
    status: string | null;
  }>) {
    if (row.equivocated !== 0n) {
      applied[row.actor] = "0";
      blocked.add(row.actor);
      complete = false;
      continue;
    }
    const floor = BigInt(applied[row.actor] ?? "0");
    if (row.sequence <= floor) {
      if (row.status !== "applied") {
        applied[row.actor] = (row.sequence - 1n).toString();
        blocked.add(row.actor);
        complete = false;
      }
      continue;
    }
    if (
      blocked.has(row.actor) ||
      row.sequence !== floor + 1n ||
      row.status !== "applied" ||
      row.equivocated !== 0n
    ) {
      blocked.add(row.actor);
      complete = false;
      if (!Object.hasOwn(applied, row.actor)) applied[row.actor] = "0";
    } else applied[row.actor] = row.sequence.toString();
  }
  return { applied, complete };
}
