import type Database from "better-sqlite3";
import { Buffer } from "./bytes";
import { bytesHash } from "./objects";

export type ReplicaDiagnosticPhase =
  | "lifecycle"
  | "capture"
  | "plan"
  | "commit"
  | "transport"
  | "resource";
export type ReplicaDiagnosticAction =
  | "open"
  | "start"
  | "stop"
  | "state"
  | "transaction"
  | "converted"
  | "prepared"
  | "installed"
  | "unconfirmed"
  | "rollback"
  | "stale"
  | "publication"
  | "checkpoint"
  | "upload"
  | "download"
  | "cursor-reset"
  | "session-reset"
  | "apply"
  | "summary";
export interface ReplicaDiagnosticDetail {
  readonly role?: "source" | "candidate";
  readonly codec?: number;
  readonly lww?: number;
  readonly deleteWins?: number;
  readonly count?: number;
  readonly bytes?: number;
  readonly pending?: number;
  readonly failed?: number;
  readonly waiting?: number;
  readonly conflicts?: number;
  readonly applied?: number;
  readonly durationMs?: number;
  readonly eventHash?: string;
  readonly cursorHash?: string;
  readonly revision?: string;
  readonly outcome?:
    | "idle"
    | "waiting"
    | "error"
    | "stopped"
    | "syncing"
    | "applied"
    | "unchanged"
    | "stale";
  readonly mode?: "window" | "append" | "full";
}
export interface ReplicaDiagnosticEvent extends ReplicaDiagnosticDetail {
  readonly version: 1;
  readonly library: string;
  readonly actor: string;
  readonly syncRound: string;
  readonly phase: ReplicaDiagnosticPhase;
  readonly action: ReplicaDiagnosticAction;
  readonly errorCode?: string;
  readonly time: number;
}
const phases: readonly ReplicaDiagnosticPhase[] = [
  "lifecycle",
  "capture",
  "plan",
  "commit",
  "transport",
  "resource",
];
const actions: readonly ReplicaDiagnosticAction[] = [
  "open",
  "start",
  "stop",
  "state",
  "transaction",
  "converted",
  "prepared",
  "installed",
  "unconfirmed",
  "rollback",
  "stale",
  "publication",
  "checkpoint",
  "upload",
  "download",
  "cursor-reset",
  "session-reset",
  "apply",
  "summary",
];
export const replicaDiagnosticId = (value: string) => bytesHash(Buffer.from(value)).slice(0, 16);
const errorCodes = new Set([
  "RESOURCE_INVALID",
  "REPLICA_RESOURCES_INVALID",
  "REPLICA_FAILURE",
  "REPLICA_CANCELLED",
  "REPLICA_CAPACITY",
  "REPLICA_CLOSED",
  "REPLICA_WORKER_FAILED",
  "REPLICA_OBJECT_HASH_MISMATCH",
  "REPLICA_INPUT_INVALID",
  "REPLICA_INPUT_INCOMPATIBLE",
  "REPLICA_IDENTITY_CHANGED",
  "REPLICA_CAPTURE_PENDING",
  "REPLICA_REGISTRATION_CONFLICT",
  "REPLICA_REGISTRATION_MIGRATION_REQUIRED",
  "REPLICA_PROFILE_UPGRADE_CONFLICT",
  "REPLICA_PROVIDER_CHANGED",
  "REPLICA_DATA_SCOPE_CONFLICT",
  "REPLICA_DATA_SCOPE_INVALID",
  "REPLICA_DATA_SCOPE_MIGRATION_REQUIRED",
  "REPLICA_SCHEMA_HISTORY_INVALID",
  "REPLICA_INSTALL_INVALID",
  "REPLICA_INSTALL_FAILED",
  "REPLICA_INSTALL_CAPACITY",
  "REPLICA_QUERY_CAPACITY",
  "REPLICA_QUERY_INVALID",
  "DATABASE_REPLACED",
  "DATABASE_CONNECTION_CHANGED",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_FULL",
  "SQLITE_CORRUPT",
  "SQLITE_NOTADB",
  "SQLITE_IOERR",
  "SQLITE_READONLY",
  "SQLITE_CONSTRAINT",
  "SQLITE_CONSTRAINT_FOREIGNKEY",
  "SQLITE_CONSTRAINT_UNIQUE",
  "SQLITE_CONSTRAINT_CHECK",
  "SQLITE_CONSTRAINT_TRIGGER",
  "SQLITE_ABORT",
  "SQLITE_INTERRUPT",
]);
const safeCode = (value: string) =>
  errorCodes.has(value) || /^REPLICA_HTTP_[1-5][0-9]{2}$/.test(value);
export function replicaDiagnosticError(error: unknown): string {
  if (error instanceof Error) {
    const code = /^([A-Z0-9_]+)(?=:|$)/.exec(error.message)?.[1];
    if (code && safeCode(code)) return code;
    if (error.name === "AbortError") return "REPLICA_CANCELLED";
    const sqlite = Reflect.get(error, "code");
    if (typeof sqlite === "string" && safeCode(sqlite)) return sqlite;
  }
  return "REPLICA_FAILURE";
}
function detail(input: ReplicaDiagnosticDetail): ReplicaDiagnosticDetail {
  const result: Record<string, number | string> = {};
  for (const key of [
    "codec",
    "lww",
    "deleteWins",
    "count",
    "bytes",
    "pending",
    "failed",
    "waiting",
    "conflicts",
    "applied",
    "durationMs",
  ] as const) {
    const value = input[key];
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= Number.MAX_SAFE_INTEGER
    )
      result[key] = Math.round(value * 100) / 100;
  }
  for (const key of ["eventHash", "cursorHash"] as const) {
    const value = input[key];
    if (value && /^[a-f0-9]{16,64}$/.test(value)) result[key] = value.slice(0, 16);
  }
  if (input.role === "source" || input.role === "candidate") result.role = input.role;
  if (input.revision && /^(0|[1-9][0-9]{0,19})$/.test(input.revision))
    result.revision = input.revision;
  if (
    input.outcome &&
    ["idle", "waiting", "error", "stopped", "syncing", "applied", "unchanged", "stale"].includes(
      input.outcome
    )
  )
    result.outcome = input.outcome;
  if (input.mode && ["window", "append", "full"].includes(input.mode)) result.mode = input.mode;
  return result;
}

/** 只接受封闭字段；日志失败不能改变业务事务，轮询重复状态不落盘。 */
export class ReplicaDiagnostics {
  readonly library: string;
  readonly actor: string;
  #round = "local";
  #events: ReplicaDiagnosticEvent[] = [];
  #states = new Map<string, string>();
  #suppressed = 0;
  constructor(
    configuration: { source: string; epoch: string; actor: string },
    private readonly sink: (event: ReplicaDiagnosticEvent) => void = event =>
      console.info("[replica]", JSON.stringify(event)),
    private readonly now = () => Date.now()
  ) {
    this.library = replicaDiagnosticId(JSON.stringify([configuration.source, configuration.epoch]));
    this.actor = replicaDiagnosticId(configuration.actor);
  }
  setRound(round: string): void {
    if (/^[a-z0-9-]{1,64}$/.test(round)) this.#round = round;
  }
  emit(
    phase: ReplicaDiagnosticPhase,
    action: ReplicaDiagnosticAction,
    input: ReplicaDiagnosticDetail = {},
    error?: unknown
  ): void {
    if (!phases.includes(phase) || !actions.includes(action)) return;
    const event: ReplicaDiagnosticEvent = {
      ...detail(input),
      version: 1,
      library: this.library,
      actor: this.actor,
      syncRound: this.#round,
      phase,
      action,
      ...(error === undefined ? {} : { errorCode: replicaDiagnosticError(error) }),
      time: this.now(),
    };
    this.#events.push(event);
    if (this.#events.length > 128) this.#events.shift();
    try {
      this.sink({ ...event });
    } catch {
      /* 诊断不能阻断原队列或事务。 */
    }
  }
  changed(
    phase: ReplicaDiagnosticPhase,
    action: ReplicaDiagnosticAction,
    input: ReplicaDiagnosticDetail = {},
    error?: unknown
  ): void {
    const key = `${phase}:${action}`;
    const stable = { ...detail(input), durationMs: undefined };
    const value = JSON.stringify([
      stable,
      error === undefined ? null : replicaDiagnosticError(error),
    ]);
    if (this.#states.get(key) === value) {
      this.#suppressed++;
      return;
    }
    this.#states.set(key, value);
    this.emit(phase, action, input, error);
  }
  forward(input: ReplicaDiagnosticEvent): void {
    if (!input || input.library !== this.library || input.actor !== this.actor) return;
    const before = this.#round;
    this.setRound(input.syncRound);
    const error =
      typeof input.errorCode === "string" && safeCode(input.errorCode)
        ? new Error(input.errorCode)
        : undefined;
    this.emit(input.phase, input.action, input, error);
    this.#round = before;
  }
  snapshot() {
    return {
      version: 1 as const,
      library: this.library,
      actor: this.actor,
      suppressed: this.#suppressed,
      recent: this.#events.map(event => ({ ...event })),
    };
  }
  run<T>(
    phase: ReplicaDiagnosticPhase,
    action: ReplicaDiagnosticAction,
    body: () => T,
    input: ReplicaDiagnosticDetail = {}
  ): T {
    const start = this.now();
    try {
      const value = body();
      if (this.now() - start >= 500)
        this.emit(phase, action, { ...input, durationMs: this.now() - start });
      return value;
    } catch (error) {
      this.changed(phase, "rollback", input, error);
      throw error;
    }
  }
}

export interface ReplicaDiagnosticState {
  readonly registered: boolean;
  readonly revision?: string;
  readonly sequence?: string;
  readonly lamport?: string;
  readonly queues: Readonly<Record<string, string>>;
  readonly watermarks: readonly { actor: string; sequence: string }[];
  readonly watermarksTruncated: boolean;
}
/** 只读聚合，不解码事件、正文、路径、资源清单或冲突载荷。 */
export function replicaDiagnosticStateSql(tables: ReadonlySet<string>): string {
  const counts: [string, string][] = [];
  for (const table of [
    "replica_outbox",
    "replica_inbox",
    "replica_capture_batches",
    "replica_capture_parts",
    "replica_publications",
    "replica_publication_pending",
    "replica_publication_disputes",
  ])
    if (tables.has(table)) counts.push([table, `SELECT CAST(count(*) AS TEXT) FROM ${table}`]);
  for (const status of ["received", "incompatible", "invalid"])
    if (tables.has("replica_inbox"))
      counts.push([
        `inbox_${status}`,
        `SELECT CAST(count(*) AS TEXT) FROM replica_inbox WHERE status='${status}'`,
      ]);
  for (const status of ["waiting", "conflict"])
    if (tables.has("replica_applications"))
      counts.push([
        `applications_${status}`,
        `SELECT CAST(count(*) AS TEXT) FROM replica_applications WHERE status='${status}'`,
      ]);
  if (tables.has("resource_blobs") && tables.has("resource_local_files")) {
    counts.push(["resources", "SELECT CAST(count(*) AS TEXT) FROM resource_blobs"]);
    counts.push([
      "resources_without_local_file",
      "SELECT CAST(count(*) AS TEXT) FROM resource_blobs b WHERE NOT EXISTS(SELECT 1 FROM resource_local_files f WHERE f.blob_id=b.id)",
    ]);
  }
  const selects = counts.map(([name, sql]) => `SELECT 'queue' kind,'${name}' name,(${sql}) value`);
  if (tables.has("replica_state"))
    for (const [name, column] of [
      ["revision", "revision"],
      ["sequence", "next_sequence"],
      ["lamport", "lamport"],
    ])
      selects.push(
        `SELECT 'state' kind,'${name}' name,CAST(${column} AS TEXT) value FROM replica_state WHERE id='main'`
      );
  if (tables.has("replica_events"))
    selects.push(
      "SELECT 'watermark' kind,actor name,sequence value FROM (SELECT actor,CAST(max(sequence) AS TEXT) sequence FROM replica_events GROUP BY actor ORDER BY actor LIMIT 129)"
    );
  return selects.length ? selects.join(" UNION ALL ") : "SELECT '' kind,'' name,'' value WHERE 0";
}
export const replicaDiagnosticCatalogSql = "SELECT name FROM sqlite_schema WHERE type='table'";
export function decodeReplicaDiagnosticState(value: unknown): ReplicaDiagnosticState {
  if (!Array.isArray(value) || value.length > 160)
    throw new Error("REPLICA_DIAGNOSTICS_INVALID: 只读摘要无效");
  const counter = (value: unknown): string => {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value))
      throw new Error("REPLICA_DIAGNOSTICS_INVALID: 水位或计数无效");
    return value;
  };
  const queues: Record<string, string> = {};
  const state: Record<string, string> = {};
  const watermarks: { actor: string; sequence: string }[] = [];
  const allowed = new Set([
    "replica_outbox",
    "replica_inbox",
    "replica_capture_batches",
    "replica_capture_parts",
    "replica_publications",
    "replica_publication_pending",
    "replica_publication_disputes",
    "inbox_received",
    "inbox_incompatible",
    "inbox_invalid",
    "applications_waiting",
    "applications_conflict",
    "resources",
    "resources_without_local_file",
  ]);
  for (const row of value) {
    if (!row || typeof row !== "object" || typeof row.name !== "string")
      throw new Error("REPLICA_DIAGNOSTICS_INVALID");
    if (row.kind === "queue" && allowed.has(row.name)) queues[row.name] = counter(row.value);
    else if (row.kind === "state" && ["revision", "sequence", "lamport"].includes(row.name))
      state[row.name] = counter(row.value);
    else if (row.kind === "watermark")
      watermarks.push({ actor: replicaDiagnosticId(row.name), sequence: counter(row.value) });
    else throw new Error("REPLICA_DIAGNOSTICS_INVALID");
  }
  return {
    registered: state.revision !== undefined,
    ...(state.revision === undefined
      ? {}
      : {
          revision: state.revision,
          sequence: counter(state.sequence),
          lamport: counter(state.lamport),
        }),
    queues,
    watermarks: watermarks.slice(0, 128),
    watermarksTruncated: watermarks.length > 128,
  };
}
export function readReplicaDiagnosticState(db: Database.Database): ReplicaDiagnosticState {
  const tables = new Set(
    (db.prepare(replicaDiagnosticCatalogSql).all() as { name: string }[]).map(row => row.name)
  );
  return decodeReplicaDiagnosticState(db.prepare(replicaDiagnosticStateSql(tables)).all());
}

export interface ReplicaDiagnosticSummary {
  readonly version: 1;
  readonly library?: string;
  readonly actor?: string;
  readonly suppressed: number;
  readonly recent: readonly ReplicaDiagnosticEvent[];
  readonly state: ReplicaDiagnosticState;
}
