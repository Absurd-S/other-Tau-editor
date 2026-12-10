import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import {
  AutomaticReplicaSync,
  type ReplicaObjectProvider,
  type ReplicationStatus,
  type ReplicaDataScope,
} from "@tau/database-replication/transport";
import { createMobileReplicaWorker } from "./replica-worker/endpoint";
import type { WorkerReplicaOptions } from "./replica-worker/protocol";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { MobileReplicaResources } from "./replica-resources";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { mobilePdfSessionSync } from "./replica-session-preparation";
import { ReplicaResourceGcChannel } from "@tau/database-replication/resource-gc-channel";
import {
  replicaLocalResourceGcPlanPages,
  replicaLocalFactGcPlanPages,
} from "@tau/database-replication/resource-gc-fence";
import { ReplicaFactGcChannel } from "@tau/database-replication/fact-gc-channel";
import { replicaHistoryGcPorts } from "@tau/database-replication/main/history-gc-endpoint";
import type { ReplicaCollectionTarget } from "@tau/database-replication/main/registration";

type MobileReplicaProvider = ReplicaObjectProvider & { close?(): Promise<void> };
export interface MobileReplicaRegistration {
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
}

/** 暂停释放隔离规划与网络会话，恢复只从原生耐久队列继续。 */
export class MobileReplicaHost {
  readonly diagnostics: ReplicaDiagnostics;
  private queue: Promise<unknown> = Promise.resolve();
  private session: Session | undefined;
  private controller: AbortController | undefined;
  private wanted = false;
  private closed = false;
  private generation = 0;
  private state: ReplicationStatus = { phase: "stopped" };
  private listeners = new Set<(status: ReplicationStatus) => void>();
  private registration: MobileReplicaRegistration;
  private recovering?: Promise<void>;
  private needsRecovery = false;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  constructor(
    registration: MobileReplicaRegistration,
    private readonly check: () => void,
    private readonly transport?: ReplicaInvoke
  ) {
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
    const poll = registration.pollMilliseconds ?? 1000;
    if (!Number.isSafeInteger(poll) || poll < 100 || poll > 2_147_483_647)
      throw new Error("复制轮询间隔无效");
  }
  get status() {
    const collection = this.session?.collection;
    return {
      ...this.state,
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
    if (!session?.resources) return;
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
    });
    const recovering = task
      .catch(error => {
        if (this.wanted && !this.closed && generation === this.generation) {
          this.publish({
            phase: "error",
            error: error instanceof Error ? error.message : String(error),
          });
          clearTimeout(this.recoveryTimer);
          this.recoveryTimer = setTimeout(() => {
            this.recoveryTimer = undefined;
            void this.resume().catch(error =>
              this.diagnostics.changed("lifecycle", "resume", {}, error)
            );
          }, this.registration.pollMilliseconds ?? 1000);
        }
        throw error;
      })
      .finally(() => {
        if (this.recovering === recovering) this.recovering = undefined;
      });
    this.recovering = recovering;
    return recovering;
  }
  resume(): Promise<void> {
    if (this.needsRecovery && this.session && this.registration.rejoin) return this.recover();
    return this.openSession(true);
  }
  private openSession(allowRecovery: boolean): Promise<void> {
    if (this.closed) return Promise.reject(new Error("REPLICA_CLOSED: 移动同步宿主已关闭"));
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
        if (this.registration.enabled && !(await this.registration.enabled())) {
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
      if (this.session?.worker.closed) {
        await this.retire(this.session);
        this.session = undefined;
      }
      if (this.session) {
        await this.session.sync.flush();
        return;
      }
      this.diagnostics.emit("lifecycle", "resume");
      const controller = new AbortController();
      this.controller = controller;
      const check = () => {
        if (
          controller.signal.aborted ||
          !this.wanted ||
          this.closed ||
          generation !== this.generation
        )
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
          this.diagnostics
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
              this.diagnostics
            )
          : undefined;
        const sessions = worker.endpoint.profile.tables.some(
          table => table.name === "chat_session_records"
        )
          ? mobilePdfSessionSync(this.registration.scope, check, this.transport, this.diagnostics)
          : undefined;
        const endpoint = worker.endpoint;
        const collection =
          resources && (endpoint.protocolEpoch ?? 0) >= 2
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
          (endpoint.protocolEpoch ?? 0) >= 2 &&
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
        const sync = new AutomaticReplicaSync(
          worker.endpoint,
          provider,
          this.registration.schemaRevision,
          this.registration.pollMilliseconds ?? 1000,
          resources &&
            (async () => {
              const started = Date.now();
              this.diagnostics.changed("resource", "start", { tables: ["resource_blobs"] });
              const progress = await resources.sync();
              const durationMs = Date.now() - started;
              if (durationMs >= 1000)
                this.diagnostics.emit("resource", "prepared", {
                  tables: ["resource_blobs"],
                  count: progress.examined,
                  pending: progress.pending,
                  failed: progress.failed.length,
                  durationMs,
                });
              await sessions?.capture();
              await sessions?.receive();
              return progress;
            }),
          this.registration.dataScope,
          this.diagnostics,
          undefined,
          (collection || historyCollection) &&
            (async context => {
              await collection?.run(context);
              await historyCollection?.run(context);
            })
        );
        const unsubscribe = sync.onStatus(status => {
          if (!controller.signal.aborted && this.wanted && generation === this.generation) {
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
        await sync.start();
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
      }
    }).catch(async error => {
      if (
        allowRecovery &&
        this.registration.rejoin &&
        String(error).includes("REPLICA_DEVICE_RETIRED")
      )
        await this.recover();
      else throw error;
    });
  }
  private retire(session: Session): Promise<void> {
    return (session.closing ??= (async () => {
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
  pause(): Promise<void> {
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.wanted = false;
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

export function bindMobileReplicaLifecycle(host: MobileReplicaHost): () => Promise<void> {
  const resume = () => {
    if (document.visibilityState === "hidden")
      void host.pause().catch(error => host.diagnostics.changed("lifecycle", "stop", {}, error));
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
