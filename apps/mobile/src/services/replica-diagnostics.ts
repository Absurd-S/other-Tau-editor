import { invoke } from "@tauri-apps/api/core";
import { nativeValue, readSqlValue } from "@tau/db-schema/replication";
import {
  replicaDiagnosticCatalogSql,
  replicaDiagnosticStateSql,
  decodeReplicaDiagnosticState,
  readReplicaDiagnosticEvent,
  type ReplicaDiagnosticEvent,
  type ReplicaDiagnosticSummary,
} from "@tau/database-replication/diagnostics";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import { mobileReplicaBackgroundDiagnostics } from "./replica-background";
import { trackLibraryRequest } from "./ipc-requests";
import type { ReplicaInvoke } from "./replica-capture";

export async function readMobileReplicaDiagnostics(
  context: ContentWriteContext,
  check: () => void,
  transport: ReplicaInvoke = invoke
): Promise<ReplicaDiagnosticSummary> {
  const active = () => {
    check();
    assertContentWriteContext(context);
  };
  let nativeEvents: ReplicaDiagnosticEvent[] = [];
  const query = async (sql: string) => {
    active();
    const result = await trackLibraryRequest(
      transport<{ rows: Record<string, unknown>[]; recent?: unknown }>("replica_diagnostic_query", {
        payload: { database: context.database, generation: context.generation, sql },
      }),
      "replica_diagnostic_query"
    );
    active();
    if (!result || !Array.isArray(result.rows))
      throw new Error("REPLICA_DIAGNOSTICS_INVALID: 只读回执无效");
    if (Array.isArray(result.recent) && result.recent.length <= 128)
      nativeEvents = result.recent
        .map(readReplicaDiagnosticEvent)
        .filter((value): value is ReplicaDiagnosticEvent => value !== undefined);

    return result.rows.map(row =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, nativeValue(readSqlValue(value))])
      )
    );
  };
  const tables = new Set((await query(replicaDiagnosticCatalogSql)).map(row => String(row.name)));
  const state = decodeReplicaDiagnosticState(await query(replicaDiagnosticStateSql(tables)));
  active();
  const runtime = mobileReplicaBackgroundDiagnostics(context) ?? {
    version: 1 as const,
    recent: [],
    suppressed: 0,
  };
  return {
    ...runtime,
    recent: [...runtime.recent, ...nativeEvents]
      .sort((left, right) => left.time - right.time)
      .slice(-128),
    state,
  };
}
