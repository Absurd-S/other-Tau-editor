import { createReplicaResourceFactReader } from "@tau/database-replication/resource-facts";
import {
  REPLICA_RESOURCE_PAGE_LIMIT,
  replicaResourcePageBudget,
  replicaResourcePageSql,
} from "@tau/database-replication/resource-sync-page";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { invoke } from "@tauri-apps/api/core";
import { Buffer } from "@tau/database-replication/bytes";
import {
  bytesHash,
  libraryObjectRoot,
  type ReplicaObjectProvider,
  type ReplicationStatus,
} from "@tau/database-replication/transport";
import {
  readResourceMaterial,
  isUnavailableResource,
  resourceReferenceId,
} from "@tau/db-schema/replication";
import type { ChunkManifest } from "@tau/db-schema/sync-protocol";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { trackLibraryRequest } from "./ipc-requests";
import { trimReplicaResourceCache } from "@tau/database-replication/resource-cache";
import { replicaLocalResourceGcPlanPages } from "@tau/database-replication/resource-gc-fence";
import { ReplicaResourceObjects } from "@tau/database-replication/resource-objects";
import type { ReplicaResourceGcInspection } from "@tau/database-replication/resource-gc-participant";

type ResourceProgress = NonNullable<ReplicationStatus["resources"]>;
interface ResourceEndpoint {
  rows(sql: string): Promise<Record<string, unknown>[]>;
  prepareReferenceTarget?(target: string): Promise<void>;
}
const chunkHash = async (bytes: Uint8Array) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer)).toString("hex");

export async function archiveMobileReplicaResource(
  scope: { readonly database: string; readonly generation: string; readonly sourceId: string },
  reference: string,
  check: () => void,
  transport: ReplicaInvoke = invoke,
  legacyOriginalMissing = false
): Promise<string> {
  check();
  const result = await trackLibraryRequest(
    transport<string>("library_resource", {
      payload: {
        scope: {
          expectedDatabaseName: scope.database,
          expectedGeneration: scope.generation,
          expectedSourceId: scope.sourceId,
        },
        action: legacyOriginalMissing ? "archiveLegacy" : "archive",
        reference,
      },
    }),
    "library_resource"
  );
  check();
  resourceReferenceId(result);
  return result;
}

/** 清单随事实复制，分片逐个校验；完整原件确认后才记录本机可用。 */
export class MobileReplicaResources {
  private readonly factSql = createReplicaResourceFactReader(sql => this.endpoint.rows(sql));
  private after = "";
  private completed = new Set<string>();
  private failures = new Map<string, string>();
  private published = new Set<string>();
  private readonly scope: MobileCaptureScope;
  private readonly root: string;
  private readonly objects: ReplicaResourceObjects;
  private referencesPrepared = false;
  private cacheRounds = 0;
  private cacheBytes = 0;
  constructor(
    scope: MobileCaptureScope,
    private readonly endpoint: ResourceEndpoint,
    private readonly provider: ReplicaObjectProvider,
    private readonly check: () => void,
    private readonly transport: ReplicaInvoke = invoke,
    private readonly diagnostics = new ReplicaDiagnostics({
      source: scope.configuration.sourceId,
      epoch: scope.configuration.epoch,
      actor: scope.configuration.actor,
    }),
    private readonly quotaBytes = 256 * 1024 * 1024
  ) {
    this.scope = structuredClone(scope);
    this.root = `${libraryObjectRoot(scope.configuration.sourceId, scope.configuration.epoch)}resources/chunks/`;
    this.objects = new ReplicaResourceObjects(
      { source: scope.configuration.sourceId, epoch: scope.configuration.epoch },
      provider,
      () => this.collectionHeld(),
      () =>
        replicaLocalResourceGcPlanPages(sql => this.endpoint.rows(sql), {
          source: scope.configuration.sourceId,
          epoch: scope.configuration.epoch,
        })
    );
    if (
      !["resource_blobs", "resource_local_files"].every(table =>
        scope.configuration.tables.includes(table)
      )
    )
      throw new Error("REPLICA_RESOURCES_INVALID: 资源捕获范围不完整");
  }
  private async request<T>(
    action:
      | "resolve"
      | "readChunk"
      | "readSyncInput"
      | "readSyncState"
      | "installChunk"
      | "quarantineChunk"
      | "cacheInventory"
      | "evictCache"
      | "retentionPins",
    id = "",
    part?: number,
    bytes?: Uint8Array,
    foreground = false
  ): Promise<T> {
    this.check();
    if (
      action !== "cacheInventory" &&
      action !== "retentionPins" &&
      !(action === "readSyncState" && !id)
    )
      resourceReferenceId(`tau-resource:${id}`);
    const result = await trackLibraryRequest(
      this.transport<T>("library_resource", {
        payload: {
          scope: {
            expectedDatabaseName: this.scope.database,
            expectedGeneration: this.scope.configuration.generation,
            expectedSourceId: this.scope.configuration.sourceId,
          },
          action,
          reference: action === "readSyncState" && !id ? "" : `tau-resource:${id}`,
          background: !foreground,
          ...(part === undefined ? {} : { chunk: part }),
          ...(bytes ? { bytes: Buffer.from(bytes).toString("base64") } : {}),
        },
      }),
      "library_resource"
    );
    this.check();
    return result;
  }
  private rememberPublished(hash: string) {
    this.published.delete(hash);
    this.published.add(hash);
    if (this.published.size > 4096) {
      const first = this.published.values().next().value;
      if (first) this.published.delete(first);
    }
  }
  private async collectionHeld() {
    return (await this.readSyncState()).held;
  }
  private async readSyncState(id = "") {
    const value = await this.request<unknown>("readSyncState", id);
    if (
      !value ||
      typeof value !== "object" ||
      typeof Reflect.get(value, "held") !== "boolean" ||
      typeof Reflect.get(value, "evicted") !== "boolean"
    )
      throw new Error("RESOURCE_INVALID: 原生资源状态回执无效");
    return value as { held: boolean; evicted: boolean };
  }
  private async refreshObjects() {
    if (await this.objects.refresh(this.check)) {
      this.published.clear();
      this.completed.clear();
      this.failures.clear();
      this.after = "";
    }
  }
  private async transfer(
    id: string,
    manifest: ChunkManifest,
    requested = false,
    refresh = () => this.refreshObjects()
  ): Promise<boolean> {
    if (!requested && (await this.readSyncState(id)).evicted) return true;
    await refresh();
    if (!requested && manifest.chunks.some(part => this.objects.marked(part.sha256))) {
      if (!this.referencesPrepared) {
        if (!this.endpoint.prepareReferenceTarget)
          throw new Error("REPLICA_RESOURCE_GC_INVALID: 缺少目标引用索引端口");
        await this.endpoint.prepareReferenceTarget("resource_blobs");
        this.referencesPrepared = true;
      }
      if (
        !(
          await this.endpoint.rows(
            `SELECT 1 WHERE ${await this.factSql(`'${id}'`, { requireReference: true })}`
          )
        ).length
      )
        return true;
    }
    this.check();
    const first = manifest.chunks[0];
    const readFirst = !!first && !this.published.has(this.objects.name(first.sha256));
    let input: { path: unknown; chunk: unknown } | undefined;
    if (!requested) {
      const value = await this.request<unknown>("readSyncInput", id, readFirst ? 0 : undefined);
      if (!value || typeof value !== "object" || !("path" in value) || !("chunk" in value))
        throw new Error("RESOURCE_INVALID: 原生资源同步回执无效");
      input = value;
    }
    const ready = input ? input.path : await this.request<unknown>("resolve", id);
    if (ready !== null && typeof ready !== "string")
      throw new Error("RESOURCE_INVALID: 原生资源就绪回执无效");
    for (let index = 0; index < manifest.chunks.length; index++) {
      this.check();
      const part = manifest.chunks[index];
      if (!part) throw new Error("RESOURCE_INVALID: 分片位置缺失");
      if (typeof ready === "string" && this.published.has(this.objects.name(part.sha256))) continue;
      const encoded =
        input && index === 0 && readFirst
          ? input.chunk
          : await this.request<unknown>("readChunk", id, index);
      let bytes: Uint8Array | undefined;
      if (encoded !== null) {
        if (typeof encoded !== "string" || encoded.length > Math.ceil(part.size / 3) * 4)
          throw new Error("RESOURCE_INVALID: 原生分片回执超过预算");
        bytes = Buffer.from(encoded, "base64");
        if (bytes.length !== part.size || (await chunkHash(bytes)) !== part.sha256)
          throw new Error("RESOURCE_INVALID: 原生分片回执校验失败");
        this.check();
        if (!this.published.has(this.objects.name(part.sha256))) {
          const published = await this.objects.publish(part, bytes, this.check);
          if (!published.available && !requested) return false;
          if (published.uploaded) {
            this.diagnostics.emit("resource", "upload", {
              bytes: bytes.length,
              eventHash: part.sha256,
            });
          }
          this.check();
          if (published.available) this.rememberPublished(published.name);
        }
      } else {
        const source = await this.objects.read(part, this.check);
        this.check();
        if (!source) {
          this.diagnostics.changed("resource", "download", { eventHash: part.sha256, pending: 1 });
          return false;
        }
        bytes = source.bytes;
        const published =
          source.name === this.objects.name(part.sha256)
            ? { name: source.name, available: true }
            : await this.objects.publish(part, bytes, this.check);
        this.check();
        const installed = await this.request<unknown>("installChunk", id, index, bytes);
        if (installed !== true) throw new Error("RESOURCE_INVALID: 原生分片未确认安装");
        this.diagnostics.emit("resource", "download", {
          bytes: bytes.length,
          eventHash: part.sha256,
        });
        if (published.available) this.rememberPublished(published.name);
      }
    }
    const assembled =
      typeof ready === "string" ? ready : await this.request<unknown>("resolve", id);
    if (assembled !== null && typeof assembled !== "string")
      throw new Error("RESOURCE_INVALID: 原生文件装配回执无效");
    if (typeof ready !== "string" && typeof assembled === "string")
      this.diagnostics.emit("resource", "apply", {
        eventHash: id,
        count: manifest.chunks.length,
        bytes: manifest.chunks.reduce((total, part) => total + part.size, 0),
      });
    return typeof assembled === "string";
  }
  async resolve(reference: string): Promise<string | undefined> {
    const id = resourceReferenceId(reference);
    const ready = await this.request<unknown>("resolve", id, undefined, undefined, true);
    if (typeof ready === "string") return ready;
    if (ready !== null) throw new Error("RESOURCE_INVALID");
    const raw = (
      await this.endpoint.rows(`SELECT manifest FROM resource_blobs WHERE id='${id}'`)
    )[0]?.manifest;
    if (typeof raw !== "string") return;
    const manifest = readResourceMaterial(JSON.parse(raw), bytesHash);
    if (manifest.rootHash !== id || isUnavailableResource(manifest)) return;
    if (!(await this.transfer(id, manifest, true))) return;
    const path = await this.request<unknown>("resolve", id, undefined, undefined, true);
    if (typeof path !== "string") throw new Error("RESOURCE_INVALID");
    return path;
  }
  async trimCache() {
    if (!(await this.collectionHeld())) await this.refreshObjects();
    return trimReplicaResourceCache(
      {
        collectionHeld: () => this.collectionHeld(),
        inventory: () => this.request("cacheInventory"),
        evict: id => this.request("evictCache", id),
      },
      this.provider,
      this.root.slice(0, -"chunks/".length),
      this.quotaBytes,
      this.check,
      sha256 => this.objects.name(sha256)
    );
  }
  retentionPins(): Promise<{ complete: boolean; stamp: string; ids: readonly string[] }> {
    return this.request("retentionPins");
  }
  async quarantineBytes(
    mark: import("@tau/database-replication/resource-gc-lifecycle").VerifiedReplicaResourceGcMark,
    check: () => void
  ) {
    await this.objects.quarantine(
      mark,
      async (part, bytes) => {
        for await (const { id, index } of this.chunkLocations(part.sha256)) {
          if ((await this.request("quarantineChunk", id, index, bytes)) !== true)
            throw new Error("REPLICA_RESOURCE_GC_INVALID: 隔离分片未耐久保存");
          return;
        }
        throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机缺少隔离分片清单");
      },
      check
    );
  }
  private async *chunkLocations(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("RESOURCE_INVALID");
    let after = "",
      index = -1;
    for (;;) {
      const rows = await this.endpoint.rows(
        `SELECT b.id,c.key AS part FROM resource_blobs b,json_each(b.manifest,'$.chunks') c WHERE json_extract(c.value,'$.sha256')='${hash}' AND (b.id>'${after}' OR (b.id='${after}' AND c.key>${index})) ORDER BY b.id,c.key LIMIT 32`
      );
      if (!rows.length) return;
      for (const row of rows) {
        const part = Number(row.part);
        if (typeof row.id !== "string" || !Number.isSafeInteger(part) || part < 0)
          throw new Error("RESOURCE_INVALID: 本机原件位置无效");
        resourceReferenceId(`tau-resource:${row.id}`);
        if (row.id < after || (row.id === after && part <= index))
          throw new Error("RESOURCE_INVALID: 本机原件游标未前进");
        after = row.id;
        index = part;
        yield { id: after, index };
      }
    }
  }
  async prepareGcRelease(inspection: ReplicaResourceGcInspection): Promise<boolean> {
    await this.refreshObjects();
    return this.objects.prepareGcRelease(
      inspection,
      async part => {
        for await (const { id, index } of this.chunkLocations(part.sha256)) {
          const encoded = await this.request<unknown>("readChunk", id, index);
          if (encoded === null) continue;
          if (typeof encoded !== "string" || encoded.length > Math.ceil(part.size / 3) * 4)
            throw new Error("RESOURCE_INVALID: 本机原件回执无效");
          return Buffer.from(encoded, "base64");
        }
      },
      this.check
    );
  }
  async sync(limit = REPLICA_RESOURCE_PAGE_LIMIT): Promise<ResourceProgress> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > REPLICA_RESOURCE_PAGE_LIMIT)
      throw new Error("RESOURCE_INVALID: 资源同步分页超过预算");
    this.check();
    const excluded = new Set<string>();
    if (this.scope.configuration.tables.includes("resource_sync_blacklist"))
      for (const row of await this.endpoint.rows(
        "SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL"
      )) {
        if (typeof row.resource_id !== "string")
          throw new Error("RESOURCE_INVALID: 排除资源身份无效");
        excluded.add(resourceReferenceId(`tau-resource:${row.resource_id}`));
      }
    this.check();
    for (const id of excluded) {
      this.completed.delete(id);
      this.failures.delete(id);
    }
    const withinBudget = replicaResourcePageBudget();
    const read = async () =>
      this.endpoint.rows(
        replicaResourcePageSql(this.after, limit, await this.factSql("resource_blobs.id"))
      );
    let rows = await read();
    this.check();
    if (!rows.length && this.after) {
      this.after = "";
      rows = await read();
      this.check();
    }
    let cacheChanged = false;
    let examined = 0;
    let refreshed = false;
    const refresh = async () => {
      if (refreshed) return;
      await this.refreshObjects();
      refreshed = true;
    };
    for (const row of rows) {
      if (!withinBudget(examined)) break;
      examined++;
      if (typeof row.id !== "string") throw new Error("RESOURCE_INVALID: 资源分页身份无效");
      const id = resourceReferenceId(`tau-resource:${row.id}`);
      if (excluded.has(id)) {
        this.after = id;
        continue;
      }
      try {
        const raw = row.manifest;
        this.check();
        if (typeof raw !== "string") throw new Error("RESOURCE_INVALID: 资源清单不是文本");
        const manifest = readResourceMaterial(JSON.parse(raw), bytesHash);
        if (manifest.rootHash !== id) throw new Error("RESOURCE_INVALID: 资源身份与清单不同");
        if (
          isUnavailableResource(manifest) ||
          (await this.transfer(id, manifest, false, refresh))
        ) {
          if (!isUnavailableResource(manifest) && !this.completed.has(id)) {
            this.cacheBytes += manifest.size * 2;
            cacheChanged = true;
          }
          this.completed.add(id);
        } else this.completed.delete(id);
        this.failures.delete(id);
      } catch (error) {
        this.diagnostics.changed("resource", "apply", { eventHash: id }, error);
        this.check();
        this.completed.delete(id);
        this.failures.set(id, error instanceof Error ? error.message : String(error));
      }
      this.after = id;
    }
    const exclusionWhere = this.scope.configuration.tables.includes("resource_sync_blacklist")
      ? " AND id NOT IN (SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL)"
      : "";
    const total = (
      await this.endpoint.rows(
        `SELECT count(*) AS total FROM resource_blobs WHERE ${await this.factSql("resource_blobs.id")}${exclusionWhere}`
      )
    )[0]?.total;
    this.check();
    const count = Number(total);
    if (
      (typeof total !== "number" && typeof total !== "bigint") ||
      !Number.isSafeInteger(count) ||
      count < 0
    )
      throw new Error("RESOURCE_INVALID: 资源数量回执无效");
    if (this.cacheBytes > this.quotaBytes && (cacheChanged || ++this.cacheRounds % 32 === 0)) {
      const result = await this.trimCache();
      this.cacheBytes = Math.max(0, this.cacheBytes - result.reclaimedBytes);
    }
    return {
      examined,
      pending: Math.max(0, count - this.completed.size),
      failed: [...this.failures].map(([id, error]) => ({ id, error })),
    };
  }
}
