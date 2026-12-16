import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { ReplicaFactGcChannel } from "@tau/database-replication/fact-gc-channel";
import { replicaHistoryGcPorts } from "@tau/database-replication/main/history-gc-endpoint";
import type { ReplicaCollectionTarget } from "@tau/database-replication/main/registration";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { ReplicaResourceGcChannel } from "@tau/database-replication/resource-gc-channel";
import {
  replicaLocalFactGcPlanPages,
  replicaLocalResourceGcPlanPages,
} from "@tau/database-replication/resource-gc-fence";
import {
  defaultReplicaSyncConfiguration,
  readReplicaSyncConfiguration,
  replicaSyncRetryMilliseconds,
  type ReplicaSyncConfiguration,
  type ReplicaSyncConfigurationPort,
} from "@tau/database-replication/schedule";
import {
  AutomaticReplicaSync,
  type ReplicaDataScope,
  type ReplicaObjectProvider,
  type ReplicationStatus,
} from "@tau/database-replication/transport";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { MobileReplicaResources } from "./replica-resources";
import { mobilePdfSessionSync, type SessionObservations } from "./replica-session-preparation";
import { createMobileReplicaWorker } from "./replica-worker/endpoint";
import type { WorkerReplicaOptions } from "./replica-worker/protocol";

type MobileReplicaProvider = ReplicaObjectProvider & { close?(): Promise<void> };
export interface MobileReplicaRegistration {
  readonly uploadPolicy?: import("@tau/database-replication/resource-sync-page").ReplicaUploadPolicy;
  readonly schedule?: ReplicaSyncConfigurationPort;
  readonly canIdlePrefetch?: () => boolean;
  readonly pendingLocal?: (scope: MobileCaptureScope) => Promise<boolean>;
  readonly scope: MobileCaptureScope;
  readonly options: WorkerReplicaOptions;
  readonly schemaRevision: number;
  readonly dataScope?: ReplicaDataScope;
  readonly pollMilliseconds?: number;
  readonly provider: (signal: AbortSignal) => Promise<MobileReplicaProvider>;
  readonly enabled?: () => Promise<boolean>;
  readonly ready?: () => Promise<void>;
  readonly refreshScope?: () => Promise<MobileCaptureScope>;
  readonly rejoin?: (
    endpoint: Awaited<ReturnType<typeof createMobileReplicaWorker>>["endpoint"],
    close: () => Promise<void>,
    check: () => void
  ) => Promise<MobileCaptureScope>;
}
interface Session {
  readonly worker: Awaited<ReturnType<typeof createMobileReplicaWorker>>;
  readonly sync: AutomaticReplicaSync;
  readonly provider: ReplicaProviderSession;
  readonly unsubscribe: () => void;
  readonly resources?: MobileReplicaResources;
  readonly collection?: ReplicaResourceGcChannel;
  readonly historyCollection?: ReplicaFactGcChannel;
  closing?: Promise<void>;
  suspended?: Promise<void>;
}

/** 短暂隐藏只断开网络，显式暂停和切库同时释放隔离规划。 */
export class MobileReplicaHost {
  readonly diagnostics: ReplicaDiagnostics;
  private queue: Promise<unknown> = Promise.resolve();
  private session: Session | undefined;
  private controller: AbortController | undefined;
  private opening?: { suspended: boolean };
  private wanted = false;
  private closed = false;
  private generation = 0;
  private state: ReplicationStatus = { phase: "stopped" };
  private listeners = new Set<(status: ReplicationStatus) => void>();
  private registration: MobileReplicaRegistration;
  private recovering?: Promise<void>;
  private needsRecovery = false;
  private recoveryFailures = 0;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private sessionObservations: SessionObservations = {};
  private releaseTimer?: ReturnType<typeof setTimeout>;
  private configuration: ReplicaSyncConfiguration = defaultReplicaSyncConfiguration;
  private lastForeground = Number.NEGATIVE_INFINITY;
  private configurationRevision = 0;
  private initialized: boolean;
  private retryState?: ReturnType<AutomaticReplicaSync["retryState"]>;
  constructor(
    registration: MobileReplicaRegistration,
    private readonly check: () => void,
    private readonly transport?: ReplicaInvoke
  ) {
    this.initialized = registration.options.bootstrap === undefined;
    this.diagnostics = new ReplicaDiagnostics({
      source: registration.scope.configuration.sourceId,
      epoch: registration.scope.configuration.epoch,
      actor: registration.scope.configuration.actor,
    });
    this.registration = {
      ...registration,
      scope: structuredClone(registration.scope),
      options: structuredClone(registration.options),
      dataScope: registration.dataScope && structuredClone(registration.dataScope),
    };
    if (!Number.isSafeInteger(registration.schemaRevision) || registration.schemaRevision < 1)
      throw new Error("复制schema代次无效");
    const poll = registration.pollMilliseconds ?? defaultReplicaSyncConfiguration.pollIntervalMs;
    if (!Number.isSafeInteger(poll) || poll < 100 || poll > 2_147_483_647)
      throw new Error("复制轮询间隔无效");
  }
  get status() {
    const collection = this.session?.collection;
    return {
      ...this.state,
      pendingLargeUploads: this.session?.resources?.pendingLargeUploads,
      ...(this.session?.historyCollection
        ? {
            historyCollection: {
              canPlan: false,
              canExecute: false,
              plans: this.session.historyCollection.status,
            },
          }
        : {}),
      ...(collection
        ? {
            collection: {
              canPlan: false,
              canExecute: false,
              plans: collection.status,
            },
          }
        : {}),
    };
  }
  cancelCollection(
    id: string,
    check: () => void = () => undefined,
    target?: ReplicaCollectionTarget
  ): Promise<void> {
    return this.exclusive(async () => {
      this.check();
      const session = this.session;
      const collection = target === "history" ? session?.historyCollection : session?.collection;
      if (!session || !collection || session.closing || !this.wanted)
        throw new Error("REPLICA_RESOURCE_GC_UNAVAILABLE");
      await session.sync.maintain(context =>
        collection.cancel(id, () => {
          context.check();
          check();
          this.check();
          if (this.session !== session || !this.wanted || session.closing)
            throw new Error("REPLICA_CLOSED");
        })
      );
    });
  }
  retireDevice(actor: string, check: () => void = () => undefined): Promise<void> {
    return this.exclusive(async () => {
      this.check();
      const session = this.session;
      if (
        !session ||
        session.closing ||
        !this.wanted ||
        actor === this.registration.scope.configuration.actor
      )
        throw new Error("REPLICA_PEER_UNAVAILABLE");
      await session.sync.retireDevice(actor, () => {
        check();
        this.check();
        if (this.session !== session || !this.wanted || session.closing)
          throw new Error("REPLICA_CLOSED");
      });
      this.check();
    });
  }
  async resolveResource(reference: string) {
    this.check();
    const session = this.session;
    if (!session?.resources || session.suspended) return;
    const path = await session.resources.resolve(reference);
    this.check();
    if (this.session !== session || session.closing) throw new Error("DATABASE_REPLACED");
    return path;
  }
  onStatus(listener: (status: ReplicationStatus) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private publish(status: ReplicationStatus) {
    this.state = status;
    const snapshot = this.status;
    for (const listener of this.listeners)
      try {
        listener(snapshot);
      } catch (error) {
        this.diagnostics.changed("lifecycle", "summary", {}, error);
      }
  }
  private exclusive<T>(body: () => Promise<T>): Promise<T> {
    const task = this.queue.then(body);
    this.queue = task.catch(() => undefined);
    return task;
  }
  private updateScope(scope: MobileCaptureScope): void {
    this.sessionObservations = {};
    this.registration = {
      ...this.registration,
      scope: structuredClone(scope),
      options: {
        ...this.registration.options,
        ...(this.registration.options.profileAnchor
          ? {
              profileAnchor: {
                ...this.registration.options.profileAnchor,
                actor: scope.configuration.actor,
              },
            }
          : {}),
      },
    };
    this.diagnostics.setActor(scope.configuration.actor);
  }
  private recover(): Promise<void> {
    if (this.recovering) return this.recovering;
    this.needsRecovery = true;
    const generation = this.generation;
    const check = () => {
      if (!this.wanted || this.closed || generation !== this.generation)
        throw new Error("REPLICA_CLOSED");
      this.check();
    };
    const task = this.exclusive(async () => {
      check();
      const session = this.session;
      if (!session || !this.registration.rejoin) return;
      await session.sync.stop();
      check();
      const scope = await this.registration.rejoin(
        session.worker.endpoint,
        async () => {
          await this.retire(session);
          if (this.session === session) this.session = undefined;
        },
        check
      );
      check();
      this.updateScope(scope);
      this.needsRecovery = false;
    }).then(async () => {
      check();
      await this.openSession(false);
      this.recoveryFailures = 0;
    });
    const recovering = task
      .catch(error => {
        if (this.wanted && !this.closed && generation === this.generation) {
          this.publish({
            phase: "error",
            error: error instanceof Error ? error.message : String(error),
          });
          clearTimeout(this.recoveryTimer);
          if (this.configuration.autoSyncEnabled)
            this.recoveryTimer = setTimeout(
              () => {
                this.recoveryTimer = undefined;
                void this.resume().catch(error =>
                  this.diagnostics.changed("lifecycle", "resume", {}, error)
                );
              },
              replicaSyncRetryMilliseconds(
                this.recoveryFailures++,
                this.registration.pollMilliseconds ?? this.configuration.pollIntervalMs
              )
            );
        }
        throw error;
      })
      .finally(() => {
        if (this.recovering === recovering) this.recovering = undefined;
      });
    this.recovering = recovering;
    return recovering;
  }
  async readSyncConfiguration(): Promise<ReplicaSyncConfiguration> {
    return readReplicaSyncConfiguration(
      (await this.registration.schedule?.read()) ?? this.configuration
    );
  }
  async writeSyncConfiguration(value: ReplicaSyncConfiguration): Promise<ReplicaSyncConfiguration> {
    const config = readReplicaSyncConfiguration(value);
    const saved = (await this.registration.schedule?.write(config)) ?? config;
    this.check();
    await this.applySyncConfiguration(saved);
    return saved;
  }
  async applySyncConfiguration(value: ReplicaSyncConfiguration): Promise<void> {
    this.configuration = readReplicaSyncConfiguration(value);
    this.configurationRevision++;
    if (!this.configuration.autoSyncEnabled) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
    this.session?.resources?.configure(this.configuration.resourceDownloadMode);
    this.session?.sync.configure(this.configuration);
    if (this.configuration.autoSyncEnabled && this.wanted && !this.session)
      await this.openSession(true, false, false);
  }
  private publishLocalPending(pendingLocal: boolean) {
    if (this.state.phase === "error" || this.state.phase === "syncing") {
      this.publish({ ...this.state, pendingLocal });
      return;
    }
    this.publish({ phase: pendingLocal ? "waiting" : "idle", pendingLocal });
  }
  async refreshLocalStatus(): Promise<void> {
    if (this.registration.pendingLocal) {
      const pendingLocal = await this.registration.pendingLocal(this.registration.scope);
      this.check();
      if (this.session) await this.session.sync.refreshPending(pendingLocal);
      else this.publishLocalPending(pendingLocal);
    } else await this.session?.sync.refreshPending();
  }
  localCommitted(): void {
    this.check();
    if (this.session) this.session.sync.localCommitted();
    else this.publishLocalPending(true);
  }
  async syncNow(approved: readonly string[] = []): Promise<void> {
    if (approved.length) {
      const session = this.session;
      if (!session?.resources) throw new Error("REPLICA_CLOSED");
      await session.resources.approveLargeUploads(approved, () => {
        this.check();
        if (this.session !== session) throw new Error("DATABASE_REPLACED");
      });
    }
    const wanted = this.wanted;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.recoveryFailures = 0;
    try {
      await this.openSession(true, true, false);
      if (!this.session) throw new Error("REPLICA_CLOSED");
      try {
        await this.session.sync.syncNow();
      } catch (error) {
        if (!this.registration.rejoin || !String(error).includes("REPLICA_DEVICE_RETIRED"))
          throw error;
        await this.recover();
        if (!this.session) throw new Error("REPLICA_CLOSED");
        await this.session.sync.syncNow();
      }
    } finally {
      if (!wanted) await this.pause();
    }
  }
  private takeForeground(): boolean {
    if (
      !this.configuration.autoSyncEnabled ||
      !this.configuration.syncOnForeground ||
      Date.now() - this.lastForeground < 15_000
    )
      return false;
    this.lastForeground = Date.now();
    return true;
  }
  private optimizing = false;
  async pauseForOptimization() {
    if (this.optimizing || this.closed || this.status.phase === "syncing" || this.needsRecovery)
      throw Error("SPACE_BUSY");
    this.optimizing = true;
    const wanted = this.wanted;
    const restore = async () => {
      this.optimizing = false;
      if (this.closed) throw Error("SPACE_REPLACED");
      if (wanted && globalThis.document?.visibilityState !== "hidden") await this.resume();
    };
    try {
      await this.pause();
      return restore;
    } catch (error) {
      await restore();
      throw error;
    }
  }
  resume(): Promise<void> {
    if (this.optimizing) return Promise.resolve();
    if (
      this.configuration.autoSyncEnabled &&
      this.needsRecovery &&
      this.session &&
      this.registration.rejoin
    )
      return this.recover();
    return this.openSession(true).catch(error => {
      // 冷启动尚无传输调度器。容量故障保留提示，退避后只重试一次。
      const full = String(error).includes("REPLICA_STORAGE_FULL");
      if (
        !this.session &&
        this.wanted &&
        !this.closed &&
        this.configuration.autoSyncEnabled &&
        !this.recoveryTimer &&
        (full || String(error).includes("REPLICA_CAPTURE_PENDING"))
      ) {
        const generation = this.generation;
        this.recoveryTimer = setTimeout(
          () => {
            this.recoveryTimer = undefined;
            if (
              !this.wanted ||
              this.closed ||
              generation !== this.generation ||
              this.session ||
              !this.configuration.autoSyncEnabled
            )
              return;
            void this.openSession(true).catch(failure =>
              this.diagnostics.changed("lifecycle", "resume", {}, failure)
            );
          },
          replicaSyncRetryMilliseconds(0, this.configuration.pollIntervalMs)
        );
        if (full)
          this.publish({
            phase: "error",
            pendingLocal: true,
            error: error instanceof Error ? error.message : String(error),
          });
        else
          this.publish({
            phase: "syncing",
            pendingLocal: true,
            progress: { stage: "preparing-local" },
          });
        return;
      }
      throw error;
    });
  }
  private openSession(allowRecovery: boolean, manual = false, foreground = true): Promise<void> {
    if (this.optimizing) return Promise.reject(Error("SPACE_BUSY"));
    if (this.closed) return Promise.reject(new Error("REPLICA_CLOSED: 移动同步宿主已关闭"));
    clearTimeout(this.releaseTimer);
    this.wanted = true;
    const generation = this.generation;
    return this.exclusive(async () => {
      if (!this.wanted || this.closed || generation !== this.generation) return;
      try {
        this.check();
        if (this.registration.refreshScope) {
          const scope = await this.registration.refreshScope();
          if (scope.configuration.actor !== this.registration.scope.configuration.actor) {
            await this.releaseSession();
            this.updateScope(scope);
          }
        }
        const configurationRevision = this.configurationRevision;
        const initialConfiguration = await this.readSyncConfiguration();
        if (configurationRevision === this.configurationRevision)
          this.configuration = initialConfiguration;
        if (!manual && this.registration.enabled && !(await this.registration.enabled())) {
          await this.releaseSession();
          if (this.wanted && generation === this.generation) this.publish({ phase: "stopped" });
          return;
        }
      } catch (error) {
        this.diagnostics.changed("lifecycle", "open", {}, error);
        await this.releaseSession();
        if (this.wanted && generation === this.generation)
          this.publish({
            phase: "error",
            error: error instanceof Error ? error.message : String(error),
          });
        throw error;
      }
      if (!this.wanted || this.closed || generation !== this.generation) return;
      if (!manual && !this.configuration.autoSyncEnabled && this.initialized && !this.session) {
        await this.refreshLocalStatus();
        return;
      }
      if (this.session?.worker.closed) {
        await this.retire(this.session);
        this.session = undefined;
      }
      if (this.session) {
        const session = this.session;
        if (session.suspended) {
          const suspended = session.suspended;
          await suspended;
          if (!this.wanted || generation !== this.generation) return;
          await session.provider.resume();
          if (!this.wanted || generation !== this.generation || suspended !== session.suspended)
            return;
          session.suspended = undefined;
          session.resources?.resetPublication();
          session.resources?.configure(this.configuration.resourceDownloadMode);
          session.sync.configure(this.configuration);
          this.diagnostics.emit("lifecycle", "resume");
          await session.sync.start({
            foreground: foreground && this.configuration.syncOnForeground,
          });
        } else if (foreground && this.takeForeground()) await session.sync.foreground();
        return;
      }
      this.diagnostics.emit("lifecycle", "resume");
      const controller = new AbortController();
      this.controller = controller;
      // 首次加入可能在开库时访问网络，只有普通自动恢复可保留本机核验。
      const opening =
        !manual && !this.registration.options.bootstrap ? { suspended: false } : undefined;
      this.opening = opening;
      const check = () => {
        if (controller.signal.aborted || this.closed || generation !== this.generation)
          throw new Error("REPLICA_CLOSED: 移动同步会话已暂停");
        this.check();
      };
      let worker: Session["worker"] | undefined, provider: ReplicaProviderSession | undefined;
      this.publish({ phase: "syncing" });
      try {
        check();
        if (this.registration.options.bootstrap === "join")
          provider = new ReplicaProviderSession(signal => this.registration.provider(signal));
        worker = await createMobileReplicaWorker(
          this.registration.scope,
          this.registration.options,
          check,
          this.transport,
          controller.signal,
          provider,
          this.diagnostics,
          progress => {
            if (controller.signal.aborted || !this.wanted || generation !== this.generation) return;
            if (!this.session) return this.publish({ phase: "syncing", progress });
            // 本机捕获也可能在设备检查中触发整库核验，保留当前轮次和已观测的状态。
            if (this.state.phase === "syncing" && progress.stage === "verifying-facts")
              this.publish({ ...this.state, quietCheck: undefined, progress });
          }
        );
        check();
        await this.registration.ready?.();
        check();
        provider ??= new ReplicaProviderSession(signal => this.registration.provider(signal));
        const resources = worker.endpoint.profile.tables.some(
          table => table.name === "resource_blobs"
        )
          ? new MobileReplicaResources(
              this.registration.scope,
              worker.endpoint,
              provider,
              check,
              this.transport,
              this.diagnostics,
              undefined,
              () =>
                (typeof document === "undefined" || document.visibilityState === "visible") &&
                (this.registration.canIdlePrefetch?.() ?? true),
              this.registration.uploadPolicy
            )
          : undefined;
        let yieldSessions: (() => boolean) | undefined;
        const sessions = worker.endpoint.profile.tables.some(
          table => table.name === "chat_session_records"
        )
          ? mobilePdfSessionSync(
              this.registration.scope,
              check,
              this.transport,
              this.diagnostics,
              resources && (reference => resources.resolve(reference, "session")),
              this.sessionObservations,
              () => yieldSessions?.() ?? false
            )
          : undefined;
        const endpoint = worker.endpoint;
        const collection =
          resources && (endpoint.protocolEpoch ?? 1) >= 1
            ? new ReplicaResourceGcChannel(provider, {
                scope: await endpoint.resourceGcScope(),
                actor: endpoint.configuration.actor,
                local: () =>
                  replicaLocalResourceGcPlanPages(
                    sql => endpoint.rows(sql),
                    endpoint.configuration
                  ),
                probe: bytes => endpoint.resourceGcProbe(bytes),
                participate: request => endpoint.resourceGcParticipation(request),
                quarantineBytes: (mark, check) => resources.quarantineBytes(mark, check),
                prepareRelease: inspection => resources.prepareGcRelease(inspection),
              })
            : undefined;
        const historyCollection =
          (endpoint.protocolEpoch ?? 1) >= 1 &&
          endpoint.profile.tables.some(table =>
            table.fields.some(field => field.codec === "history-payload@1")
          )
            ? new ReplicaFactGcChannel(
                provider,
                replicaHistoryGcPorts(endpoint.historyCollection, {
                  scope: await endpoint.resourceGcScope(),
                  actor: endpoint.configuration.actor,
                  local: () =>
                    replicaLocalFactGcPlanPages(sql => endpoint.rows(sql), endpoint.configuration),
                })
              )
            : undefined;
        check();
        const sync = new AutomaticReplicaSync(
          worker.endpoint,
          provider,
          this.registration.schemaRevision,
          this.registration.pollMilliseconds,
          resources &&
            (async (_check, context) => {
              const started = Date.now();
              this.diagnostics.changed("resource", "start", { tables: ["resource_blobs"] });
              const progress = await resources.sync(undefined, context);
              const durationMs = Date.now() - started;
              if (durationMs >= 1000)
                this.diagnostics.emit("resource", "prepared", {
                  tables: ["resource_blobs"],
                  count: progress.examined,
                  pending: progress.pending,
                  failed: progress.failed.length,
                  durationMs,
                });
              if (sessions && !context.continuation && !context.shouldYield?.()) {
                yieldSessions = context.shouldYield;
                try {
                  await sessions.capture();
                  if (!context.shouldYield?.()) await sessions.receive(progress.failed);
                } finally {
                  yieldSessions = undefined;
                }
              }
              return progress;
            }),
          this.registration.dataScope,
          this.diagnostics,
          undefined,
          (collection || historyCollection) &&
            (async context => {
              await collection?.run(context);
              await historyCollection?.run(context);
            }),
          this.configuration,
          undefined,
          worker.rollupPages
        );
        if (this.retryState) sync.restoreRetryState(this.retryState);
        this.initialized = true;
        const planning = worker;
        const unsubscribe = sync.onStatus(status => {
          if (!controller.signal.aborted && this.wanted && generation === this.generation) {
            if (
              this.state.phase === "syncing" &&
              (status.phase === "idle" || status.phase === "waiting")
            )
              this.flushPageReceipt(planning, "idle");
            this.publish(status);
            if (
              allowRecovery &&
              this.registration.rejoin &&
              status.error?.includes("REPLICA_DEVICE_RETIRED")
            ) {
              this.needsRecovery = true;
              queueMicrotask(() => {
                void this.recover().catch(error =>
                  this.diagnostics.changed("lifecycle", "resume", {}, error)
                );
              });
            }
          }
        });
        this.session = {
          worker,
          provider,
          sync,
          unsubscribe,
          resources,
          collection,
          historyCollection,
        };
        // 隐藏期间完成的核验等待下一次前台登记与作用域复核，不能在后台启动订阅。
        if (opening?.suspended) {
          this.session.suspended = provider.pause();
          await this.session.suspended;
        } else await sync.start({ foreground: foreground && this.takeForeground() });
        this.needsRecovery = false;
      } catch (error) {
        this.diagnostics.changed("lifecycle", "open", {}, error);
        const report = !controller.signal.aborted && this.wanted && generation === this.generation;
        if (!this.session) {
          controller.abort();
          const results = await Promise.allSettled([worker?.close(), provider?.close?.()]);
          for (const result of results)
            if (result.status === "rejected")
              this.diagnostics.changed("lifecycle", "stop", {}, result.reason);
        }
        if (report)
          this.publish({
            phase: "error",
            error: error instanceof Error ? error.message : String(error),
          });
        if (!this.wanted || this.closed || generation !== this.generation) return;
        throw error;
      } finally {
        this.opening = undefined;
      }
    }).catch(async error => {
      if (
        allowRecovery &&
        (manual || this.configuration.autoSyncEnabled) &&
        this.registration.rejoin &&
        String(error).includes("REPLICA_DEVICE_RETIRED")
      )
        await this.recover();
      else throw error;
    });
  }
  private retire(session: Session): Promise<void> {
    return (session.closing ??= (async () => {
      this.retryState = session.sync.retryState();
      session.unsubscribe();
      const results = await Promise.allSettled([
        session.sync.stop(),
        session.worker.close(),
        session.provider.close?.(),
      ]);
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })());
  }
  private async releaseSession(): Promise<void> {
    this.controller?.abort();
    const session = this.session;
    try {
      if (session) await this.retire(session);
    } finally {
      if (this.session === session) this.session = undefined;
    }
  }
  private flushPageReceipt(worker: Session["worker"], reason: "idle" | "suspend") {
    void worker.flushPageReceipt(reason).catch(error => {
      if (!worker.closed)
        this.diagnostics.changed(
          "plan",
          "summary",
          { step: "fact-receipt", reason: "receipt-error" },
          error
        );
    });
  }
  suspend(): Promise<void> {
    const session = this.session;
    const opening = this.opening;
    if ((!session && !opening) || session?.closing || this.needsRecovery || this.recovering)
      return this.pause();
    const controller = this.controller;
    this.wanted = false;
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => {
      if (!this.wanted && this.controller === controller)
        void this.pause().catch(error => this.diagnostics.changed("lifecycle", "stop", {}, error));
    }, 60_000);
    if (!session) {
      if (opening) opening.suspended = true;
      this.publish({ phase: "stopped" });
      this.diagnostics.emit("lifecycle", "pause", { state: "paused" });
      return Promise.resolve();
    }
    return (session.suspended ??= (async () => {
      const stopped = await Promise.allSettled([session.sync.stop(), session.provider.pause()]);
      for (const result of stopped) if (result.status === "rejected") throw result.reason;
      if (this.session !== session || session.closing) return;
      this.flushPageReceipt(session.worker, "suspend");
      this.publish({ phase: "stopped" });
      this.diagnostics.emit("lifecycle", "pause", { state: "paused" });
    })());
  }
  pause(): Promise<void> {
    clearTimeout(this.releaseTimer);
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.wanted = false;
    // 完整暂停会退役提供方，新会话必须有一次连接机会。
    this.lastForeground = Number.NEGATIVE_INFINITY;
    this.generation++;
    this.controller?.abort();
    const session = this.session;
    const retiring = session ? this.retire(session) : Promise.resolve();
    void retiring.catch(() => undefined);
    return this.exclusive(async () => {
      try {
        await retiring;
      } finally {
        if (this.session === session) this.session = undefined;
        this.publish({ phase: "stopped" });
        this.diagnostics.emit("lifecycle", "pause", { state: "paused" });
      }
    });
  }
  async close(): Promise<void> {
    this.closed = true;
    try {
      await this.pause();
      this.diagnostics.emit("lifecycle", "stop", { state: "closed" });
    } finally {
      this.listeners.clear();
    }
  }
}

export function bindMobileReplicaLifecycle(
  host: Pick<MobileReplicaHost, "suspend" | "resume" | "close" | "diagnostics">
): () => Promise<void> {
  const resume = () => {
    if (document.visibilityState === "hidden")
      void host.suspend().catch(error => host.diagnostics.changed("lifecycle", "stop", {}, error));
    else
      void host.resume().catch(error => host.diagnostics.changed("lifecycle", "start", {}, error));
  };
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", resume);
  resume();
  return async () => {
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("online", resume);
    await host.close();
  };
}
