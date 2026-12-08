import log from "electron-log";
import {
  ReplicaDiagnostics,
  bindReplicaDiagnostics,
  readReplicaDiagnosticState,
} from "@tau/database-replication/diagnostics";
import type Database from "better-sqlite3";
import { desktopReplicaCodecs } from "./codecs";
import {
  compileReplicationProfile,
  replicaMetadataPolicies,
  type TableDefinition,
  type TablePolicy,
  type ReplicaCodecs,
} from "@tau/db-schema/replication";
import {
  requireMainReplicationPolicies,
  mainReplicaStorageTypes,
} from "@tau/db-schema/main-replication";
import type { DatabaseConnection } from "@/types/database-connection";
import type { DatabaseReplicaNotice } from "../../../../shared/database-reads";
import { ReplicaDriver } from "./driver";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  ReplicaStore,
  type ReplicaConfiguration,
  type ReplicaStoreOptions,
} from "@tau/database-replication/store";
import {
  replicaDatabaseConnection,
  replicaDatabasePhysicalConnection,
  prepareReplicaDatabaseConnection,
} from "./managed";
import {
  AutomaticReplicaSync,
  bytesHash,
  type ReplicaObjectProvider,
  type ReplicaDataScope,
} from "@tau/database-replication/transport";
import type { ReplicaJoinOrigin } from "@tau/database-replication/checkpoint-transfer";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { connectReplicaQueryNotifications } from "./live";
import { ReplicaResourceFiles } from "./resource-files";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { ReplicaRollupMaintenance } from "@tau/database-replication/rollup-maintenance";
import { openDesktopReplicaRollupSnapshot } from "./rollup-snapshot";

export interface DesktopReplicaRegistration {
  readonly configuration: ReplicaConfiguration;
  readonly schemaRevision: number;
  readonly dataScope?: ReplicaDataScope;
  readonly join: boolean;
  readonly joinOrigin?: ReplicaJoinOrigin;
  readonly provider: (
    signal: AbortSignal
  ) => Promise<ReplicaObjectProvider & { close?(): Promise<void> }>;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
  readonly codecs?: ReplicaCodecs;
  readonly storeOptions?: ReplicaStoreOptions;
  readonly validationTables?: readonly string[];
  readonly validateConnection?: (database: Database.Database) => void;
  readonly resourceDirectory?: string;
  readonly ready?: () => Promise<void>;
  readonly enabled?: () => Promise<boolean>;
}
interface Session {
  store: ReplicaStore;
  sync: AutomaticReplicaSync;
  provider: ReplicaProviderSession;
  release: () => void;
  validationTables?: readonly string[];
  resources?: ReplicaResourceFiles;
  closing?: Promise<void>;
  lifecycle: Promise<void>;
  generation: number;
  wanted: boolean;
}
interface Opening {
  readonly provider: ReplicaProviderSession;
  readonly finished: Promise<void>;
  closed: boolean;
}
const key = (name: string) => name.replace(/\.db$/, "");

/** 连接、传输和提交订阅共享一个资料库生命周期，普通接收保留原连接身份。 */
export class DesktopReplicaHost {
  private readonly registrations = new Map<string, DesktopReplicaRegistration>();
  private readonly sessions = new Map<string, Session>();
  private readonly openings = new Map<string, Opening>();
  constructor(private readonly notify: (notice: DatabaseReplicaNotice) => void) {}

  register(name: string, registration: DesktopReplicaRegistration): void {
    if (this.sessions.has(key(name)) || this.openings.has(key(name)))
      throw new Error("资料库复制仍在运行，先关闭原实例");
    this.registrations.set(key(name), {
      ...registration,
      configuration: structuredClone(registration.configuration),
      dataScope: registration.dataScope && structuredClone(registration.dataScope),
      validationTables: registration.validationTables && [...registration.validationTables],
    });
  }
  configured(name: string): boolean {
    return this.registrations.has(key(name));
  }
  attached(name: string, database: Database.Database): boolean {
    return (
      this.sessions.get(key(name))?.store.driver.db === replicaDatabasePhysicalConnection(database)
    );
  }
  unregister(name: string): void {
    if (this.sessions.has(key(name)) || this.openings.has(key(name)))
      throw new Error("资料库复制仍在运行，先关闭原实例");
    this.registrations.delete(key(name));
  }
  includes(name: string, table: string): boolean {
    return (
      this.sessions.get(key(name))?.store.profile.tables.some(fact => fact.name === table) === true
    );
  }
  joining(name: string): boolean {
    return this.registrations.get(key(name))?.join === true;
  }
  status(name: string) {
    const session = this.sessions.get(key(name));
    return session
      ? { ...session.sync.status, validationTables: session.validationTables }
      : { phase: "stopped" as const };
  }

  diagnosticSummary(name: string, database: Database.Database) {
    const session = this.sessions.get(key(name));
    if (session && session.store.driver.db !== replicaDatabasePhysicalConnection(database))
      throw new Error("DATABASE_CONNECTION_CHANGED: 原诊断资料库连接已变化");
    return session
      ? session.store.diagnosticSummary()
      : {
          version: 1 as const,
          recent: [],
          suppressed: 0,
          state: readReplicaDiagnosticState(replicaDatabasePhysicalConnection(database)),
        };
  }

  async open(
    name: string,
    database: Database.Database,
    connection: DatabaseConnection
  ): Promise<Database.Database> {
    const registration = this.registrations.get(key(name));
    if (!registration) return replicaDatabaseConnection(database);
    if (this.sessions.has(key(name)) || this.openings.has(key(name)))
      throw new Error("资料库复制已经登记到另一连接");
    const diagnostics = new ReplicaDiagnostics(registration.configuration, event =>
      log.info(`[replica:${event.phase}]`, JSON.stringify(event))
    );
    diagnostics.emit("lifecycle", "open");
    const capture = prepareReplicaDatabaseConnection(database);
    database = capture.database;
    const provider = new ReplicaProviderSession(signal => registration.provider(signal));
    let finish!: () => void;
    const opening: Opening = {
      provider,
      closed: false,
      finished: new Promise<void>(resolve => {
        finish = resolve;
      }),
    };
    const check = () => {
      if (opening.closed) throw new DOMException("资料库复制打开已取消", "AbortError");
    };
    this.openings.set(key(name), opening);
    let store: ReplicaStore | undefined;
    let initializing = false;
    let initialized = false;
    try {
      const policies =
        registration.policies?.(readReplicationCatalog(database)) ??
        requireMainReplicationPolicies(readReplicationCatalog(database));
      const storeOptions = {
        diagnostics,
        ...registration.storeOptions,
        ...(mainReplicaStorageTypes(policies).length
          ? (await import("./main-storage")).desktopMainReplicaStoreOptions(policies)
          : {}),
      };
      check();
      registration.validateConnection?.(database);
      const driver = new ReplicaDriver({}, database);
      const profile = await compileReplicationProfile(
        readReplicationCatalog(database),
        { ...policies, ...replicaMetadataPolicies },
        async bytes => bytesHash(bytes)
      );
      check();
      const hasResources = profile.tables.some(table => table.name === "resource_blobs");
      if (hasResources && !registration.resourceDirectory)
        throw new Error("资料库资源宿主目录尚未配置");
      const checkpoint =
        registration.join && !database.prepare("SELECT 1 FROM replica_state LIMIT 1").get()
          ? await readReplicaJoinSource(
              provider,
              registration.joinOrigin ?? {
                sourceId: registration.configuration.source,
                epoch: registration.configuration.epoch,
                profileHash: profile.hash,
                schemaRevision: registration.schemaRevision,
              },
              profile,
              registration.schemaRevision,
              storeOptions.protocolEpoch
            )
          : undefined;
      check();
      initializing = true;
      const codecs = { ...desktopReplicaCodecs, ...registration.codecs };
      store =
        checkpoint && "rollup" in checkpoint
          ? await importReplicaRollup({
              driver,
              configuration: registration.configuration,
              policies,
              rollup: checkpoint.rollup,
              schemaRevision: registration.schemaRevision,
              profileHistory: checkpoint.profileHistory,
              codecs,
              options: storeOptions,
            })
          : await ReplicaStore.open(
              driver,
              registration.configuration,
              policies,
              checkpoint,
              undefined,
              codecs,
              storeOptions
            );
      check();
      await registration.ready?.();
      check();
      const resources =
        hasResources && registration.resourceDirectory
          ? new ReplicaResourceFiles(store, registration.resourceDirectory, provider, () =>
              this.notify({
                ...connection,
                tables: ["resource_local_files"],
                revision: String(
                  driver.db
                    .prepare("SELECT revision FROM replica_state WHERE id='main'")
                    .safeIntegers(true)
                    .pluck()
                    .get()
                ),
              })
            )
          : undefined;
      const sessionFiles = new Map<string, string>();
      const receivedSessions = new Map<string, string>();
      const captureSessions = profile.tables.some(table => table.name === "chat_session_records");
      const activeStore = store;
      const maintenance = new ReplicaRollupMaintenance(
        activeStore,
        provider,
        registration.schemaRevision,
        policies,
        storeOptions,
        check => openDesktopReplicaRollupSnapshot(activeStore, policies, storeOptions, check)
      );
      const sync = new AutomaticReplicaSync(
        store,
        provider,
        registration.schemaRevision,
        1000,
        resources &&
          (async check => {
            const progress = await resources.sync(check);
            if (captureSessions) {
              const { captureMediaSessionLogs, receiveMediaSessionLogs, readSessionResource } =
                await import("./prepare-pdf-sources");
              const { replicaFilePreparation } =
                await import("../content-runtime/file-source-input");
              const current = replicaDatabaseConnection(database);
              const preparation = replicaFilePreparation(current, check);
              await captureMediaSessionLogs(
                current,
                {
                  ...preparation,
                  source: registration.configuration.source,
                },
                sessionFiles
              );
              await receiveMediaSessionLogs(current, {
                check: preparation.check,
                source: registration.configuration.source,
                cache: receivedSessions,
                read: reference => readSessionResource(resources, reference, preparation.check),
                install: async (path, before, after, currentCheck) => {
                  const { default: sessions } = await import("../pi-session-host");
                  return sessions.receiveSessionFile(path, before, after, currentCheck);
                },
              });
            }
            return progress;
          }),
        registration.dataScope,
        diagnostics,
        context => maintenance.run(context)
      );
      const session: Session = {
        store,
        sync,
        provider,
        release: connectReplicaQueryNotifications(store, connection, this.notify),
        validationTables: registration.validationTables,
        resources,
        lifecycle: Promise.resolve(),
        generation: 0,
        wanted: false,
      };
      capture.complete(store);
      store.diagnostics.emit("capture", "takeover", {
        count: profile.tables.length,
        tables: profile.tables.slice(0, 16).map(table => table.name),
      });
      bindReplicaDiagnostics(replicaDatabaseConnection(database), store.diagnostics);
      this.sessions.set(key(name), session);
      initialized = true;
      return replicaDatabaseConnection(database);
    } catch (error) {
      diagnostics.changed("lifecycle", "open", {}, error);
      try {
        await provider.close();
      } finally {
        if (store) store.close({ keepDatabase: true });
      }
      throw error;
    } finally {
      capture.finish(initializing && !initialized);
      this.openings.delete(key(name));
      finish();
    }
  }

  async start(name: string): Promise<void> {
    const session = this.sessions.get(key(name));
    if (session?.closing) throw new DOMException("资料库复制正在关闭", "AbortError");
    if (!session) return;
    session.wanted = true;
    const generation = ++session.generation;
    const wanted = () => session.wanted && session.generation === generation && !session.closing;
    const registration = this.registrations.get(key(name));
    if (registration?.enabled && !(await registration.enabled())) {
      if (wanted()) await this.pause(name);
      return;
    }
    if (!wanted()) return;
    const task = session.lifecycle
      .catch(() => undefined)
      .then(async () => {
        if (!wanted()) return;
        if (registration?.enabled && !(await registration.enabled())) {
          if (!wanted()) return;
          session.wanted = false;
          await Promise.all([session.sync.stop(), session.provider.pause()]);
          return;
        }
        if (!wanted()) return;
        await session.provider.resume();
        if (!wanted()) return;
        await session.sync.start();
      });
    session.lifecycle = task;
    await task;
  }

  async pause(name: string): Promise<void> {
    const opening = this.openings.get(key(name));
    if (opening) {
      opening.closed = true;
      const results = await Promise.allSettled([opening.provider.close(), opening.finished]);
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }
    const session = this.sessions.get(key(name));
    if (!session) return;
    session.wanted = false;
    session.generation++;
    const prior = session.lifecycle;
    const task = Promise.all([
      session.sync.stop(),
      session.provider.pause(),
      prior.catch(() => undefined),
    ]).then(() => undefined);
    session.lifecycle = task;
    await task;
  }

  async importResource(
    name: string,
    path: string,
    check: () => void = () => undefined
  ): Promise<string> {
    const session = this.sessions.get(key(name));
    if (!session?.resources) throw new Error("资料库资源同步尚未就绪");
    return session.resources.importFile(path, () => {
      check();
      if (session.closing || this.sessions.get(key(name)) !== session)
        throw new Error("资源所属资料库已切换");
    });
  }
  async resolveResource(
    name: string,
    reference: string,
    check: () => void = () => undefined
  ): Promise<string | undefined> {
    const session = this.sessions.get(key(name));
    if (!session?.resources) throw new Error("资料库资源同步尚未就绪");
    return session.resources.resolve(reference, () => {
      check();
      if (session.closing || this.sessions.get(key(name)) !== session)
        throw new Error("资源所属资料库已切换");
    });
  }

  async close(name: string): Promise<void> {
    const opening = this.openings.get(key(name));
    if (opening) {
      opening.closed = true;
      const results = await Promise.allSettled([opening.provider.close(), opening.finished]);
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }
    const session = this.sessions.get(key(name));
    if (!session) return;
    return (session.closing ??= (async () => {
      const results = await Promise.allSettled([session.sync.stop(), session.provider.close()]);
      await session.lifecycle.catch(() => undefined);
      try {
        session.release();
        session.store.close();
        session.store.diagnostics.emit("lifecycle", "stop", { state: "closed" });
      } finally {
        this.sessions.delete(key(name));
      }
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })());
  }
}
