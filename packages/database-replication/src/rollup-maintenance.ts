import { packetLengthSql } from "./packet-storage";
import {
  canonicalJson,
  replicaVectorCovers,
  type ReplicaCheckpointSource,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { readReplicationCatalog } from "./catalog";
import { readReplicaCheckpointPartNames } from "./checkpoint-transfer";
import { createHash } from "./crypto";
import { deleteReplicaObjects, replicaDeletionUnavailable } from "./object-deletion";
import { importReplicaRollup } from "./rollup-import";
import { replicaRollupBarrier, type ReplicaRollupWitness } from "./rollup-installation";
import { receiveReplicaRollup } from "./rollup-receive";
import { prepareReplicaRollupSource } from "./rollup-state";
import {
  REPLICA_ROLLUP_SECTIONS,
  publishReplicaRollup,
  readReplicaRollup,
  readReplicaRollupPage,
  replicaRollupObjectRoot,
  type VerifiedReplicaRollup,
} from "./rollup-transfer";
import type { ReplicaStore, ReplicaStoreOptions } from "./store";
import type { ReplicaMaintenanceContext, ReplicaObjectProvider } from "./transport";
import { ReplicaProviderSessionChanged } from "./transport";

async function baselineDigest(source: ReplicaCheckpointSource): Promise<string> {
  const hash = createHash("sha256");
  hash.update(canonicalJson(source.header));
  for await (const page of source.pages)
    for (const row of page) hash.update(canonicalJson(row)).update("\n");
  return hash.digest("hex");
}

export interface ReplicaRollupSnapshot {
  readonly store: ReplicaStore;
  close(): void | Promise<void>;
}

export interface ReplicaRollupProcess {
  /** 仅在尚未开始发布时允许让出，未完成的副本不能用于接纳或裁剪。 */
  execute(
    existing: string | undefined,
    context: ReplicaMaintenanceContext
  ): Promise<string | undefined>;
  close(): Promise<void>;
}

/** 封口前必须在空库完整回放并核对原检查点，独立进程和本地执行使用同一路径。 */
export async function buildVerifiedReplicaRollup(
  snapshot: ReplicaStore,
  provider: ReplicaObjectProvider,
  schemaRevision: number,
  policies: Readonly<Record<string, TablePolicy>>,
  options: ReplicaStoreOptions,
  existing?: VerifiedReplicaRollup,
  progress?: ReplicaMaintenanceContext["onProgress"]
): Promise<VerifiedReplicaRollup> {
  async function verify(rollup: VerifiedReplicaRollup) {
    const driver = snapshot.driver.scratch();
    let imported: ReplicaStore | undefined;
    try {
      const catalog = readReplicationCatalog(snapshot.driver.db);
      for (const table of catalog) driver.db.exec(table.sql);
      // 正文投影和业务触发器读取的视图不在复制表清单内。
      const views = snapshot.driver.db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type='view' AND sql IS NOT NULL ORDER BY name"
        )
        .pluck()
        .all() as string[];
      for (const sql of views) driver.db.exec(sql);
      for (const table of catalog) {
        for (const index of table.indexes) driver.db.exec(index.sql);
        for (const trigger of table.triggers) driver.db.exec(trigger.sql);
      }
      imported = await importReplicaRollup({
        driver,
        configuration: snapshot.configuration,
        policies,
        codecs: snapshot.codecs,
        schemaRevision,
        rollup,
        options: {
          ...options,
          initialization: "create",
          diagnosticRole: "candidate",
          previousProfiles: undefined,
          resolvePreviousProfiles: undefined,
        },
      });
      if (
        (await baselineDigest(imported.publicationCheckpointSource())) !==
        (await baselineDigest(snapshot.publicationCheckpointSource()))
      )
        throw new Error("REPLICA_ROLLUP_INVALID: 滚动原基线与所属资料库不符，保留原件");
    } finally {
      if (imported) imported.close();
      else driver.close();
    }
  }

  if (existing) {
    await verify(existing);
    return existing;
  }
  return publishReplicaRollup(
    provider,
    await prepareReplicaRollupSource(snapshot, schemaRevision),
    verify,
    progress
  );
}

/** 完整恢复核验先于事件裁剪；快照与提供方均只由所属宿主提供。 */
export class ReplicaRollupMaintenance {
  private verified: string | undefined;
  private deletionUnavailable = false;
  private pruned: string | undefined;
  private inspected = -Infinity;
  private retryAfter = -Infinity;
  private failures = 0;
  private generation: number | undefined;
  private belowLimit?: { stamp: string; witness?: string };
  private async measure<T>(
    step: "rollup-snapshot" | "rollup-verify" | "rollup-adopt" | "rollup-prune",
    operation: () => Promise<T>
  ): Promise<T> {
    const started = Date.now();
    try {
      const result = await operation();
      const durationMs = Date.now() - started;
      if (durationMs >= 500)
        this.source.diagnostics.emit("transport", "summary", { step, durationMs });
      return result;
    } catch (error) {
      this.source.diagnostics.changed(
        "transport",
        "summary",
        { step, durationMs: Date.now() - started, outcome: "error" },
        error
      );
      throw error;
    }
  }
  constructor(
    private readonly source: ReplicaStore,
    private readonly provider: ReplicaObjectProvider,
    private readonly schemaRevision: number,
    private readonly policies: Readonly<Record<string, TablePolicy>>,
    private readonly options: ReplicaStoreOptions,
    private readonly snapshot: (
      check: () => void
    ) => Promise<ReplicaRollupSnapshot | ReplicaRollupProcess | undefined>,
    private readonly limits = { events: 5000, bytes: 32 * 1024 * 1024, intervalMs: 60000 }
  ) {}

  private due(
    stamp: string,
    applied: Readonly<Record<string, string>>,
    witness?: ReplicaRollupWitness
  ): boolean {
    if (this.belowLimit?.stamp === stamp && this.belowLimit.witness === witness?.id) return false;
    const manifest = witness
      ? (JSON.parse(witness.manifest) as VerifiedReplicaRollup["manifest"])
      : undefined;
    if (manifest && manifest.current.profile !== this.source.profile.hash) return true;
    // 只有已结算的连续水位可按序号差计数。达到条数门槛后不再读取原包。
    const ranges = [];
    let count = 0;
    for (const [actor, sequence] of Object.entries(applied)) {
      const floor = BigInt(
        manifest && Object.hasOwn(manifest.covered, actor) ? manifest.covered[actor] : "0"
      );
      const last = BigInt(sequence);
      if (last <= floor) continue;
      count += Number(last - floor);
      if (count >= this.limits.events) return true;
      ranges.push({ actor, floor, last });
    }
    if (ranges.length) {
      const query = this.source.driver.db
        .prepare(
          `SELECT COALESCE(sum(${packetLengthSql("payload")}),0) FROM replica_events WHERE actor=? AND sequence>? AND sequence<=?`
        )
        .pluck();
      let bytes = 0;
      for (const { actor, floor, last } of ranges) {
        bytes += Number(query.get(actor, floor, last));
        if (bytes >= this.limits.bytes) return true;
      }
    }
    this.belowLimit = { stamp, witness: witness?.id };
    return false;
  }

  private async barrier(
    context: ReplicaMaintenanceContext,
    rollup: VerifiedReplicaRollup
  ): Promise<boolean> {
    context.check();
    await this.source.preparePeerHorizon();
    context.check();
    const position = this.source.peerPosition(),
      peers = await context.peers();
    const own = peers.devices.find(device => device.current)?.watermark;
    return (
      position.settled &&
      own?.applied[this.source.configuration.actor] === position.localSequence &&
      replicaVectorCovers(position.applied, rollup.manifest.covered) &&
      replicaRollupBarrier(
        { id: rollup.id, manifest: canonicalJson(rollup.manifest) },
        rollup.manifest,
        peers
      )
    );
  }

  private async remove(
    context: ReplicaMaintenanceContext,
    rollup: VerifiedReplicaRollup,
    names: readonly string[]
  ): Promise<boolean> {
    if (!names.length) return true;
    if (!this.provider.deleteObjects || !(await this.barrier(context, rollup))) return false;
    context.check();
    try {
      await deleteReplicaObjects(this.provider.deleteObjects.bind(this.provider), names);
    } catch (error) {
      context.check();
      if (!replicaDeletionUnavailable(error)) throw error;
      this.deletionUnavailable = true;
      if (error.message === "REPLICA_DELETE_FORBIDDEN") context.onDeletePermission?.(true);
      return false;
    }
    for (const name of names) {
      context.check();
      if ((await this.provider.get(name)) !== undefined)
        throw new Error("REPLICA_DELETE_UNCONFIRMED: 原件仍在滚动材料，等待重试删除");
    }
    this.source.diagnostics.emit("transport", "prune", {
      count: names.length,
      eventHash: rollup.id,
    });
    return true;
  }

  private async prune(
    context: ReplicaMaintenanceContext,
    rollup: VerifiedReplicaRollup
  ): Promise<boolean> {
    if (!(await this.barrier(context, rollup))) return false;
    // 回执证明当时能够恢复；本轮实际删除前重新验证远端替代页。
    for (const kind of REPLICA_ROLLUP_SECTIONS)
      for await (const { part, bytes } of rollup.parts(kind)) {
        context.check();
        if (rollup.fields)
          for (const item of readReplicaRollupPage(bytes, part)) {
            await rollup.fields(item, kind);
            context.check();
          }
      }
    for (const root of context.eventRoots) {
      for await (const names of this.names(context, root)) {
        for (let offset = 0; offset < names.length; offset += 128) {
          const batch = names.slice(offset, offset + 128),
            covered = new Set(
              this.source.archivedEncodings({
                id: rollup.id,
                hashes: batch.map(name => name.slice(root.length, -4)),
              })
            );
          if (
            !(await this.remove(
              context,
              rollup,
              batch.filter(name => covered.has(name.slice(root.length, -4)))
            ))
          )
            return false;
        }
      }
    }
    const parts = await readReplicaCheckpointPartNames(
      this.provider,
      context.dataRoot,
      rollup.manifest.original,
      rollup.manifest.baselineRowCount
    );
    for (let offset = 0; offset < parts.length; offset += 256)
      if (!(await this.remove(context, rollup, parts.slice(offset, offset + 256)))) return false;
    return true;
  }

  private async *names(
    context: ReplicaMaintenanceContext,
    root: string
  ): AsyncGenerator<readonly string[]> {
    let after: string | undefined;
    const cursors = new Set<string>();
    do {
      context.check();
      const page = await this.provider.list(root, after);
      if (
        !Array.isArray(page.names) ||
        new Set(page.names).size !== page.names.length ||
        page.names.some(
          name => !name.startsWith(root) || !/^[a-f0-9]{64}\.bin$/.test(name.slice(root.length))
        )
      )
        throw new Error("REPLICA_DELETE_INVALID: 对象列举越界，原材料保留");
      yield page.names;
      after = page.next || undefined;
      if (after && (!page.names.length || cursors.has(after)))
        throw new Error("REPLICA_DELETE_INVALID: 对象列举游标未前进");
      if (after) cursors.add(after);
    } while (after);
  }

  private async hasPrunable(
    context: ReplicaMaintenanceContext,
    rollup: VerifiedReplicaRollup
  ): Promise<boolean> {
    for (const root of context.eventRoots)
      for await (const names of this.names(context, root))
        for (let offset = 0; offset < names.length; offset += 128)
          if (
            this.source.archivedEncodings({
              id: rollup.id,
              hashes: names.slice(offset, offset + 128).map(name => name.slice(root.length, -4)),
            }).length
          )
            return true;
    const allowed = new Set(
      await readReplicaCheckpointPartNames(
        this.provider,
        context.dataRoot,
        rollup.manifest.original,
        rollup.manifest.baselineRowCount
      )
    );
    for await (const names of this.names(context, `${context.dataRoot}checkpoint-parts/`))
      if (names.some(name => allowed.has(name))) return true;
    return false;
  }

  async run(context: ReplicaMaintenanceContext): Promise<void> {
    if (this.generation !== context.generation) {
      this.generation = context.generation;
      this.verified = undefined;
      this.pruned = undefined;
      this.deletionUnavailable = false;
      this.inspected = -Infinity;
      this.belowLimit = undefined;
      this.retryAfter = -Infinity;
      this.failures = 0;
    }
    const now = Date.now();
    if (
      now < this.retryAfter ||
      now - this.inspected < this.limits.intervalMs ||
      this.source.protocolEpoch === undefined ||
      this.source.protocolEpoch < 1 ||
      context.shouldYield?.()
    )
      return;
    await this.source.preparePeerHorizon();
    context.check();
    const stamp = this.source.driver.stamp();
    const position = this.source.peerPosition();
    if (!position.settled) return;
    this.inspected = now;
    try {
      context.check();
      const receipt = this.source.rollupReceipt();
      const scope = { ...this.source.configuration, protocolEpoch: this.source.protocolEpoch };
      const missing =
        receipt &&
        !(await this.provider.get(`${replicaRollupObjectRoot(scope)}manifests/${receipt.id}.json`));
      context.check();
      if (context.shouldYield?.() || this.source.driver.stamp() !== stamp) return;
      const merge =
        context.rollupUnion !== undefined &&
        replicaVectorCovers(position.applied, context.rollupUnion);
      const due = merge || Boolean(missing) || this.due(stamp, position.applied, receipt);
      if (
        !due &&
        receipt &&
        this.verified === receipt.id &&
        (this.pruned === receipt.id || this.deletionUnavailable || !this.provider.deleteObjects)
      )
        return;
      let rollup =
        receipt && !missing
          ? await readReplicaRollup(this.provider, { ...scope, id: receipt.id })
          : undefined;
      if (due || (receipt && this.verified !== receipt.id)) {
        if (
          !due &&
          rollup &&
          (this.deletionUnavailable ||
            !this.provider.deleteObjects ||
            !(await this.barrier(context, rollup)) ||
            !(await this.hasPrunable(context, rollup)))
        )
          return;
        if (
          rollup &&
          due &&
          !merge &&
          rollup.manifest.current.profile === this.source.profile.hash &&
          !(await this.barrier(context, rollup))
        )
          return;
        // 建立私有副本时可以让出。已进入发布、接纳或裁剪流程的核验不能中断或省略。
        const defer = new Error("REPLICA_ROLLUP_DEFERRED");
        const checkSnapshot = () => {
          context.check();
          if (context.shouldYield?.()) throw defer;
        };
        const snapshot = await this.measure("rollup-snapshot", async () => {
          try {
            checkSnapshot();
            return await this.snapshot(checkSnapshot);
          } catch (error) {
            if (error !== defer) throw error;
          }
        });
        if (!snapshot) return;
        try {
          context.check();
          if (context.shouldYield?.()) return;
          context.onProgress?.({ stage: due ? "publishing-rollup" : "verifying-rollup" });
          if ("execute" in snapshot) {
            const id = await this.measure("rollup-verify", () =>
              snapshot.execute(due ? undefined : rollup?.id, context)
            );
            context.check();
            if (id === undefined) return;
            if (!due && id !== rollup?.id) throw new Error("REPLICA_ROLLUP_INVALID");
            if (due) rollup = await readReplicaRollup(this.provider, { ...scope, id });
          } else {
            rollup = await buildVerifiedReplicaRollup(
              snapshot.store,
              {
                list: this.provider.list.bind(this.provider),
                get: this.provider.get.bind(this.provider),
                putImmutable: async (name, bytes) => {
                  await this.provider.putImmutable(name, bytes);
                  context.onRollupUpload?.(bytes.byteLength);
                },
              },
              this.schemaRevision,
              this.policies,
              this.options,
              due ? undefined : rollup,
              context.onProgress
            );
          }
        } finally {
          await snapshot.close();
        }
        if (!rollup) return;
        context.check();
        const verified = rollup;
        await this.measure("rollup-adopt", () =>
          receiveReplicaRollup(this.source, verified, this.schemaRevision, context.check)
        );
        this.verified = rollup.id;
        if (due)
          this.source.diagnostics.emit("transport", "rollup", {
            count: rollup.manifest.currentRowCount,
            eventHash: rollup.id,
          });
        this.failures = 0;
        this.retryAfter = -Infinity;
      }
      if (
        rollup &&
        !this.deletionUnavailable &&
        this.provider.deleteObjects &&
        this.verified === rollup.id &&
        this.pruned !== rollup.id &&
        (await this.measure("rollup-prune", () => this.prune(context, rollup!)))
      )
        this.pruned = rollup.id;
    } catch (error) {
      if (error instanceof ReplicaProviderSessionChanged) throw error;
      // 完整校验可能比例行检查间隔更长，从失败时刻开始退避，避免积压的唤醒立即重跑。
      this.failures = Math.min(this.failures + 1, 4);
      this.retryAfter =
        Date.now() + Math.min(3600000, this.limits.intervalMs * 10 * 2 ** (this.failures - 1));
      this.source.diagnostics.changed("transport", "unconfirmed", {}, error);
    }
  }
}
