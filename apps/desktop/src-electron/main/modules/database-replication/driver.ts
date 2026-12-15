import Database from "better-sqlite3";
import { observeReplicaConnection } from "../../services/replica-memory";
import { replicaImageDigest, verifiedReplicaImage, type VerificationHost } from "./verified-image";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ReplicaDriver as SharedReplicaDriver } from "@tau/database-replication/driver";
import { replicaDiagnosticError } from "@tau/database-replication/diagnostics";
export type { CapturedRow, NativeScalar } from "@tau/database-replication/driver";

export interface ReplicaDriverOptions {
  readonly nativeBinding?: string;
  readonly verificationHost?: VerificationHost;
  readonly configure?: (database: Database.Database) => void;
}

const require = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
const { cppdb } = require(
  join(dirname(require.resolve("better-sqlite3/package.json")), "lib/util.js")
) as { cppdb: symbol };

function nativeHandle(database: Database.Database): object {
  const handle: unknown = Reflect.get(database, cppdb);
  if (!handle || typeof handle !== "object") throw new Error("同步数据库句柄不可用");
  return handle;
}

function nativeCommand(database: Database.Database, name: string, ...args: unknown[]): unknown {
  const handle = nativeHandle(database);
  const command: unknown = Reflect.get(handle, "tauSync");
  if (typeof command !== "function") throw new Error("同步原生端口未启用");
  return Reflect.apply(command, handle, [name, ...args]);
}

export function readReplicaImageDigest(
  db: Database.Database,
  input: Parameters<typeof replicaImageDigest>[0],
  check: () => void
) {
  return db.transaction(() => {
    if (
      Number(db.pragma("main.page_count", { simple: true })) !== input.pages ||
      Number(db.pragma("main.page_size", { simple: true })) !== input.pageSize
    )
      throw new Error("REPLICA_PLAN_STALE");
    return replicaImageDigest(input, (buffer, firstPage) => {
      check();
      nativeCommand(db, "imagePages", buffer, firstPage);
    });
  })();
}

/** 在线备份会重写文件变更计数、结构 cookie 和版本有效计数，结构本身仍逐页核对。 */
export function upgradeImageDigest(
  db: Database.Database,
  progress: (completed: number, total: number) => void
) {
  return db.transaction(() => {
    const total = Number(db.pragma("page_count", { simple: true }));
    const pageSize = Number(db.pragma("page_size", { simple: true }));
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const hash = createHash("sha256");
    for (let offset = 0; offset < total; offset += buffer.length / pageSize) {
      const chunk = buffer.subarray(0, Math.min(buffer.length, (total - offset) * pageSize));
      nativeCommand(db, "imagePages", chunk, offset + 1);
      if (!offset) for (const start of [24, 40, 92]) chunk.fill(0, start, start + 4);
      hash.update(chunk);
      progress(offset + chunk.length / pageSize, total);
    }
    return hash.digest("hex");
  })();
}

/** 私有写页只存在于规划线程的回滚事务中，底层快照只读。 */
export function openPlanningSnapshot(source: Database.Database): Database.Database {
  return nativeCommand(source, "snapshot", () => new Database(":memory:")) as Database.Database;
}

const connectionNames = new WeakMap<object, string>();
export function bindDatabaseConnectionName(database: Database.Database, name: string): void {
  connectionNames.set(nativeHandle(database), name);
}
export function databaseConnectionName(database: Database.Database): string {
  return (
    connectionNames.get(nativeHandle(database)) ??
    (database.memory ? database.name : basename(database.name))
  );
}

interface CommitEffects {
  readonly database: Database.Database;
  readonly pending: Map<string, { effect: () => void; publication?: CommitEffectPublication }>;
  readonly wake: () => void;
  scheduled: NodeJS.Immediate | undefined;
  ignoredChanges: bigint;
  publication?: CommitEffectPublication;
}
interface CommitEffectPublication {
  status: "pending" | "published" | "discarded";
}
const commitEffects = new WeakMap<object, CommitEffects>();
const effectTable = "tau_commit_effects";
export const domainEventQueue = "tau_domain_event_queue";
const consumedEvents = new WeakMap<object, bigint>();
const effectBatch = 256;
const rawPrepare = (db: Database.Database, sql: string): Database.Statement =>
  Database.prototype.prepare.call(db, sql);
const totalChanges = (db: Database.Database): bigint =>
  rawPrepare(db, "SELECT total_changes()").safeIntegers(true).pluck().get() as bigint;

/** 工作线程只交付已提交的临时事件，不让队列自身推进原连接的业务写水位。 */
export function appendReplicaEvents(db: Database.Database, events: readonly string[]) {
  const handle = nativeHandle(db);
  const insert = rawPrepare(
    db,
    `INSERT INTO temp.${domainEventQueue}(payload) SELECT value FROM json_each(?)`
  );
  const { changes } = insert.run(JSON.stringify(events));
  consumedEvents.set(handle, (consumedEvents.get(handle) ?? 0n) + BigInt(changes));
}

/** 只扣除临时队列实际删除的行，触发器造成的其他变化仍须使复制水位失效。 */
export function consumeDomainEvents(db: Database.Database, through?: bigint): void {
  const handle = nativeHandle(db);
  const remove = rawPrepare(
    db,
    `DELETE FROM temp.${domainEventQueue}${through === undefined ? "" : " WHERE seq<=?"}`
  );
  const { changes } = through === undefined ? remove.run() : remove.run(through);
  consumedEvents.set(handle, (consumedEvents.get(handle) ?? 0n) + BigInt(changes));
}

function effectWrite<T>(state: CommitEffects, body: () => T): T {
  const before = totalChanges(state.database);
  try {
    return body();
  } finally {
    state.ignoredChanges += totalChanges(state.database) - before;
  }
}
function dispatchCommitEffect(effect: () => void) {
  try {
    effect();
  } catch (error) {
    console.error("[database] 提交后通知失败", { errorCode: replicaDiagnosticError(error) });
  }
}

function flushCommitEffects(state: CommitEffects): void {
  const db = state.database;
  if (!db.open) {
    state.pending.clear();
    return;
  }
  if (db.inTransaction) return;
  const exists = rawPrepare(
    db,
    "SELECT 1 FROM temp.sqlite_schema WHERE type='table' AND name=?"
  ).get(effectTable);
  if (!exists) {
    state.pending.clear();
    return;
  }
  const tokens = rawPrepare(db, `SELECT token FROM temp.${effectTable} ORDER BY rowid LIMIT ?`)
    .pluck()
    .all(effectBatch) as string[];
  if (!tokens.length) {
    state.pending.clear();
    return;
  }
  const ready = tokens.filter(token => state.pending.get(token)?.publication?.status !== "pending");
  if (!ready.length) return;
  effectWrite(state, () =>
    rawPrepare(
      db,
      `DELETE FROM temp.${effectTable} WHERE token IN (${ready.map(() => "?").join(",")})`
    ).run(...ready)
  );
  const effects = ready.flatMap(token => {
    const entry = state.pending.get(token);
    state.pending.delete(token);
    return entry && entry.publication?.status !== "discarded" ? [entry.effect] : [];
  });
  if (!rawPrepare(db, `SELECT 1 FROM temp.${effectTable} LIMIT 1`).get()) state.pending.clear();
  for (const effect of effects) {
    if (!db.open) {
      state.pending.clear();
      break;
    }
    dispatchCommitEffect(effect);
  }
  if (tokens.length === effectBatch && db.open) state.wake();
}

function commitEffectState(db: Database.Database): CommitEffects {
  const handle = nativeHandle(db);
  let state = commitEffects.get(handle);
  if (!state) {
    const created: CommitEffects = {
      database: db,
      pending: new Map(),
      scheduled: undefined,
      ignoredChanges: 0n,
      wake() {
        if (created.scheduled || !created.database.open) return;
        created.scheduled = setImmediate(() => {
          created.scheduled = undefined;
          try {
            flushCommitEffects(created);
          } catch (error) {
            console.error("[database] 提交后通知队列读取失败", {
              errorCode: replicaDiagnosticError(error),
            });
          }
        });
      },
    };
    nativeCommand(db, "watchCommit", created.wake);
    commitEffects.set(handle, created);
    state = created;
  }
  return state;
}

/** 原生规划缓存的本机提交需等实际主库 CAS 确认后才允许分发。 */
export function holdDatabaseCommitEffects(db: Database.Database): {
  publish(): void;
  discard(): void;
} {
  const state = commitEffectState(db);
  if (state.publication) throw new Error("提交效果已在等待原生确认");
  const publication: CommitEffectPublication = { status: "pending" };
  state.publication = publication;
  const finish = (status: "published" | "discarded") => {
    if (publication.status !== "pending") return;
    publication.status = status;
    if (state.publication === publication) state.publication = undefined;
    state.wake();
  };
  return { publish: () => finish("published"), discard: () => finish("discarded") };
}

/** 回执与原保存点一起回滚；原生 hook 只唤醒，不把提交前回调当作提交证明。 */
export function afterDatabaseCommit(db: Database.Database, effect: () => void): void {
  const known = commitEffects.get(nativeHandle(db));
  if (!db.inTransaction && !known?.publication) {
    dispatchCommitEffect(effect);
    return;
  }
  const state = known ?? commitEffectState(db);
  Database.prototype.exec.call(
    db,
    `CREATE TEMP TABLE IF NOT EXISTS ${effectTable}(token TEXT PRIMARY KEY NOT NULL)`
  );
  const token = randomUUID();
  const queue = state;
  effectWrite(queue, () =>
    rawPrepare(db, `INSERT INTO temp.${effectTable}(token)VALUES(?)`).run(token)
  );
  state.pending.set(token, {
    effect,
    ...(state.publication ? { publication: state.publication } : {}),
  });
}

export function readDatabaseTables<T>(
  database: Database.Database,
  body: () => T
): {
  value: T;
  tables: readonly string[];
} {
  nativeCommand(database, "readStart");
  let tables: unknown;
  let value: T;
  try {
    value = body();
    if (value && typeof value === "object" && typeof Reflect.get(value, "then") === "function")
      throw new Error("读取依赖采集不能跨越异步工作");
  } finally {
    tables = nativeCommand(database, "readEnd");
  }
  if (!Array.isArray(tables) || !tables.every(table => typeof table === "string"))
    throw new Error("读取依赖回执无效");
  return { value, tables };
}

/** Node-API连接与提交效果由桌面宿主持有；SQL复制行为使用共享端口。 */
export class ReplicaDriver extends SharedReplicaDriver {
  override readonly stampChange = (before: string, after: string) => {
    const [data, schema] = JSON.parse(before);
    const [nextData, nextSchema] = JSON.parse(after);
    if (schema !== nextSchema) return "schema-changed" as const;
    return data !== nextData ? ("external-commit" as const) : ("connection-changes" as const);
  };

  constructor(
    readonly options: ReplicaDriverOptions = {},
    input: string | Buffer | Database.Database = ":memory:"
  ) {
    let database: Database.Database;
    if (typeof input === "string" || Buffer.isBuffer(input))
      database = new Database(input, options);
    else {
      if (!input.open || input.inTransaction || options.nativeBinding)
        throw new Error("接管连接要求已打开、空闲且没有替换原生绑定");
      database = input;
    }
    const host =
      options.verificationHost ??
      (process.versions.electron && process.type === "browser"
        ? (require("electron") as typeof import("electron")).app
        : undefined);
    // 大批次捕获反复核对写前水位，复用语句但每次都从同一连接读最新值。
    const dataVersion = rawPrepare(database, "PRAGMA data_version").safeIntegers(true).pluck();
    const schemaVersion = rawPrepare(database, "PRAGMA schema_version").safeIntegers(true).pluck();
    const changes = rawPrepare(database, "SELECT total_changes()").safeIntegers(true).pluck();
    super({
      database,
      command: (name, value) => nativeCommand(database, name, value),
      fork: value =>
        new ReplicaDriver(options, value instanceof Uint8Array ? Buffer.from(value) : value),
      scratch: () => {
        const scratch = new ReplicaDriver(options, "");
        try {
          scratch.db.pragma("cache_size=-16384");
          return scratch;
        } catch (error) {
          scratch.close();
          throw error;
        }
      },
      stamp: () =>
        JSON.stringify(
          [
            dataVersion.get(),
            schemaVersion.get(),
            (changes.get() as bigint) -
              (commitEffects.get(nativeHandle(database))?.ignoredChanges ?? 0n) -
              (consumedEvents.get(nativeHandle(database)) ?? 0n),
          ],
          (_, value: unknown) => (typeof value === "bigint" ? String(value) : value)
        ),
      copyFactTable: (mirror, name) => {
        nativeCommand(database, "copyFactTable", nativeHandle(mirror), name);
      },
      verifiedImage:
        host &&
        ((scope, context, operation, evidence) =>
          verifiedReplicaImage(
            host,
            database,
            scope,
            context,
            operation,
            (buffer, firstPage) => nativeCommand(database, "imagePages", buffer, firstPage),
            evidence
          )),
      readTables: body => readDatabaseTables(database, body),
    });
    options.configure?.(database);
    observeReplicaConnection(database, db => nativeCommand(db, "memory"));
  }
}
