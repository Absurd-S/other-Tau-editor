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

/** 完整恢复核验先于事件裁剪；快照与提供方均只由所属宿主提供。 */
export class ReplicaRollupMaintenance {
  private verified: string | undefined;
  private deletionUnavailable = false;
  private pruned: string | undefined;
  private inspected = -Infinity;
  private generation: number | undefined;
  constructor(
    private readonly source: ReplicaStore,
    private readonly provider: ReplicaObjectProvider,
    private readonly schemaRevision: number,
    private readonly policies: Readonly<Record<string, TablePolicy>>,
    private readonly options: ReplicaStoreOptions,
    private readonly snapshot: (check: () => void) => Promise<ReplicaRollupSnapshot>,
    private readonly limits = { events: 5000, bytes: 32 * 1024 * 1024, intervalMs: 60000 }
  ) {}

  private due(witness?: ReplicaRollupWitness): boolean {
    const manifest = witness
      ? (JSON.parse(witness.manifest) as VerifiedReplicaRollup["manifest"])
      : undefined;
    if (manifest && manifest.current.profile !== this.source.profile.hash) return true;
    let count = 0,
      bytes = 0;
    const query = this.source.driver.db.prepare(
      "SELECT count(*) AS count,COALESCE(sum(length(payload)),0) AS bytes FROM replica_events WHERE actor=? AND sequence>?"
    );
    for (const actor of Object.keys(this.source.peerPosition().applied)) {
      const row = query.get(actor, BigInt(manifest?.covered[actor] ?? "0")) as {
        count: bigint;
        bytes: bigint;
      };
      count += Number(row.count);
      bytes += Number(row.bytes);
    }
    return count >= this.limits.events || bytes >= this.limits.bytes;
  }

  private async verify(snapshot: ReplicaStore, rollup: VerifiedReplicaRollup): Promise<void> {
    const driver = snapshot.driver.scratch();
    let imported: ReplicaStore | undefined;
    try {
      const catalog = readReplicationCatalog(snapshot.driver.db);
      for (const table of catalog) driver.db.exec(table.sql);
      for (const table of catalog) {
        for (const index of table.indexes) driver.db.exec(index.sql);
        for (const trigger of table.triggers) driver.db.exec(trigger.sql);
      }
      imported = await importReplicaRollup({
        driver,
        configuration: snapshot.configuration,
        policies: this.policies,
        codecs: snapshot.codecs,
        schemaRevision: this.schemaRevision,
        rollup,
        options: {
          ...this.options,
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

  private async barrier(
    context: ReplicaMaintenanceContext,
    rollup: VerifiedReplicaRollup
  ): Promise<boolean> {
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
    }
    if (
      this.source.protocolEpoch === undefined ||
      this.source.protocolEpoch < 1 ||
      !this.source.peerPosition().settled
    )
      return;
    const now = Date.now();
    if (now - this.inspected < this.limits.intervalMs) return;
    this.inspected = now;
    try {
      context.check();
      const receipt = this.source.rollupReceipt();
      const scope = { ...this.source.configuration, protocolEpoch: this.source.protocolEpoch };
      const missing =
        receipt &&
        !(await this.provider.get(`${replicaRollupObjectRoot(scope)}manifests/${receipt.id}.json`));
      let rollup =
        receipt && !missing
          ? await readReplicaRollup(this.provider, { ...scope, id: receipt.id })
          : undefined;
      const merge =
        context.rollupUnion !== undefined &&
        replicaVectorCovers(this.source.peerPosition().applied, context.rollupUnion);
      const due = merge || Boolean(missing) || this.due(receipt);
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
        context.onProgress?.({ stage: due ? "publishing-rollup" : "verifying-rollup" });
        const snapshot = await this.snapshot(context.check);
        try {
          if (due)
            rollup = await publishReplicaRollup(
              this.provider,
              await prepareReplicaRollupSource(snapshot.store, this.schemaRevision),
              candidate => this.verify(snapshot.store, candidate),
              context.onProgress
            );
          if (!rollup) return;
          context.check();
          if (!due) await this.verify(snapshot.store, rollup);
          context.check();
          await receiveReplicaRollup(this.source, rollup, this.schemaRevision, context.check);
          this.verified = rollup.id;
          if (due)
            this.source.diagnostics.emit("transport", "rollup", {
              count: rollup.manifest.currentRowCount,
              eventHash: rollup.id,
            });
        } finally {
          await snapshot.close();
        }
      }
      if (
        rollup &&
        !this.deletionUnavailable &&
        this.provider.deleteObjects &&
        this.verified === rollup.id &&
        this.pruned !== rollup.id &&
        (await this.prune(context, rollup))
      )
        this.pruned = rollup.id;
    } catch (error) {
      if (error instanceof ReplicaProviderSessionChanged) throw error;
      this.source.diagnostics.changed("transport", "unconfirmed", {}, error);
    }
  }
}
