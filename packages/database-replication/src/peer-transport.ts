import { decodeReplicaPeerRecord } from "@tau/db-schema/replication";
import { Buffer } from "./bytes";
import { bytesHash } from "./objects";
import type { ReplicaPeerEndpoint, ReplicaPeerView } from "./peers";
import type { ReplicaEndpoint, ReplicaObjectProvider } from "./transport";

export function supportsReplicaPeers(
  endpoint: ReplicaEndpoint
): endpoint is ReplicaEndpoint & ReplicaPeerEndpoint {
  return [
    "peerPosition",
    "preparePeerWatermark",
    "peerView",
    "peerRecords",
    "knownPeerRecords",
    "receivePeer",
    "confirmPeer",
    "retirePeer",
  ].every(key => typeof Reflect.get(endpoint, key) === "function");
}

/** 控制记录也走不可变字节端口；其失败不会授权任何删除。 */
export class ReplicaPeerChannel {
  private readonly root: string;
  private readonly actorHash: string;
  private healthy = true;
  private ownUnconfirmed = false;
  private currentDigest?: string;
  private pendingTarget?: string;
  private readonly pendingReads = new Map<string, Promise<Uint8Array | undefined>>();
  resetReads(): void {
    this.pendingReads.clear();
    this.pendingTarget = undefined;
  }
  constructor(
    private readonly endpoint: ReplicaEndpoint & ReplicaPeerEndpoint,
    private readonly provider: ReplicaObjectProvider,
    libraryRoot: string,
    private readonly names: (prefix: string) => Promise<readonly string[]>,
    private readonly schemaRevision: number
  ) {
    this.root = `${libraryRoot}peers/`;
    this.actorHash = bytesHash(Buffer.from(endpoint.configuration.actor));
  }

  private name(bytes: Uint8Array): string {
    const record = decodeReplicaPeerRecord(bytes);
    return `${this.root}${bytesHash(Buffer.from(record.actor))}/${bytesHash(bytes)}.json`;
  }

  private async publish(bytes: Uint8Array, fresh = false, listed = false): Promise<void> {
    const name = this.name(bytes),
      hash = bytesHash(bytes);
    let saved = fresh
      ? undefined
      : listed && this.provider.getListed
        ? await this.provider.getListed(name)
        : await this.provider.get(name);
    if (!saved) {
      await this.provider.putImmutable(name, bytes);
      saved = await (this.provider.getListed?.(name) ?? this.provider.get(name));
    }
    if (!saved || bytesHash(saved) !== hash)
      throw new Error("REPLICA_PEER_INVALID: 设备声明尚未确认");
    await this.endpoint.confirmPeer(hash);
  }

  async view(): Promise<ReplicaPeerView> {
    await this.endpoint.preparePeerHorizon?.("records");
    const view = await this.endpoint.peerView();
    return { ...view, verified: view.verified && this.healthy };
  }

  private async receive(
    names: readonly string[],
    interrupted?: () => boolean | void,
    wake?: Promise<void>
  ) {
    for (let offset = 0; offset < names.length; offset += 128) {
      if (interrupted?.()) return false;
      const batch = names.slice(offset, offset + 128).map(name => ({
        name,
        parts: name.startsWith(this.root)
          ? /^([a-f0-9]{64})\/([a-f0-9]{64})\.json$/.exec(name.slice(this.root.length))
          : null,
      }));
      const known = new Map(
        (
          await this.endpoint.knownPeerRecords(
            batch.flatMap(item => (item.parts?.[2] ? [item.parts[2]] : []))
          )
        ).map(item => [item.digest, item])
      );
      const missing = [];
      for (const { name, parts } of batch) {
        if (!parts?.[1] || !parts[2]) {
          this.healthy = false;
          continue;
        }
        const actor = parts[1],
          digest = parts[2];
        const receipt = known.get(digest);
        if (!receipt) missing.push({ name, actor, digest });
        else if (
          receipt.status === "invalid" ||
          !receipt.actor ||
          bytesHash(Buffer.from(receipt.actor)) !== actor
        )
          this.reject(actor);
      }
      for (let i = 0; i < missing.length; i += 8) {
        if (interrupted?.()) return false;
        const window = missing.slice(i, i + 8);
        // 只让其他设备的只读请求让行。重新列举仍命中同一目标和摘要时复用，接纳、确认与游标均留在当前轮次内。
        const target = wake && this.provider.targetIdentity;
        if (!target || this.pendingTarget !== target) this.resetReads();
        this.pendingTarget = target;
        const read = async (name: string) =>
          this.provider.getListed?.(name) ?? this.provider.get(name);
        const loading = Promise.allSettled(
          window.map(({ name }) => {
            const task = this.pendingReads.get(name) ?? read(name);
            if (target && this.pendingReads.size < 8) this.pendingReads.set(name, task);
            return task;
          })
        );
        const downloads = await (wake ? Promise.race([loading, wake]) : loading);
        if (!downloads) return false;
        for (const { name } of window) this.pendingReads.delete(name);
        const incoming = [];
        for (const [index, result] of downloads.entries()) {
          if (result.status === "rejected") throw result.reason;
          const { actor, digest } = window[index]!;
          const bytes = result.value;
          if (!bytes || bytesHash(bytes) !== digest) {
            this.reject(actor);
            continue;
          }
          try {
            if (bytesHash(Buffer.from(decodeReplicaPeerRecord(bytes).actor)) !== actor) {
              this.reject(actor);
              continue;
            }
          } catch {
            // 损坏的原包仍交给存储层留存。
            this.reject(actor);
          }
          incoming.push({ actor, bytes });
        }
        if (!incoming.length) continue;
        if (this.endpoint.receivePeerBatch) {
          const statuses = await this.endpoint.receivePeerBatch(incoming.map(item => item.bytes));
          for (const [index, item] of incoming.entries())
            if (statuses[index] !== "known") this.reject(item.actor);
        } else {
          for (const item of incoming)
            if ((await this.endpoint.receivePeer(item.bytes)) !== "known") this.reject(item.actor);
        }
      }
    }
    return true;
  }

  private reject(actor: string) {
    this.healthy = false;
    if (actor === this.actorHash) this.ownUnconfirmed = true;
  }

  async before(
    changes?: readonly string[],
    deferOthers?: () => boolean,
    inspection?: { names: readonly string[]; check(): void }
  ): Promise<{
    publishedSequence: string;
    canPublish: boolean;
    complete: boolean;
    finish?: (wake?: Promise<void>) => Promise<{ complete: boolean } | undefined>;
  }> {
    this.healthy = true;
    this.ownUnconfirmed = false;
    this.currentDigest = undefined;
    const names =
      changes?.filter(name => name.startsWith(this.root)) ??
      inspection?.names ??
      (await this.names(this.root));
    const listed = new Set(names);
    if (deferOthers && names.some(name => !name.startsWith(this.root + this.actorHash + "/"))) {
      // 退役记录按被退役设备归档。只有已确认的本机才能先传业务，完整目录到齐前不能签发水位或回收。
      const own = this.root + this.actorHash + "/";
      await this.receive(names.filter(name => name.startsWith(own)));
      const current = (await this.view()).devices.find(device => device.current);
      if (
        this.healthy &&
        !this.ownUnconfirmed &&
        current?.state === "active" &&
        current.watermark
      ) {
        const position = await this.position(current);
        this.healthy = false;
        return {
          ...position,
          complete: false,
          finish: async wake => {
            this.healthy = true;
            if (
              !(await this.receive(
                names.filter(name => !name.startsWith(own)),
                deferOthers,
                wake
              ))
            ) {
              this.healthy = false;
              return;
            }
            const paused = new Error("设备核验等待下一轮");
            try {
              return await this.confirm(Boolean(changes), listed, () => {
                if (deferOthers()) throw paused;
              });
            } catch (error) {
              if (error !== paused) throw error;
              this.healthy = false;
              return;
            }
          },
        };
      }
      await this.receive(names.filter(name => !name.startsWith(own)));
    } else await this.receive(names, inspection?.check);
    return this.confirm(Boolean(changes), listed, inspection?.check);
  }

  private async confirm(changes: boolean, listed: ReadonlySet<string>, check?: () => void) {
    check?.();
    let retired = false;
    await this.endpoint.preparePeerHorizon?.("records");
    const records = await this.endpoint.peerRecords();
    const confirmed = new Set<string>();
    if (changes) {
      for (const receipt of await this.endpoint.knownPeerRecords(records.map(bytesHash)))
        if (receipt.status === "known" && receipt.published === 1n) confirmed.add(receipt.digest);
    }
    for (const record of records) {
      check?.();
      const digest = bytesHash(record);
      if (!confirmed.has(digest)) await this.publish(record, false, listed.has(this.name(record)));
      const value = decodeReplicaPeerRecord(record);
      if (value.kind === "watermark" && value.actor === this.endpoint.configuration.actor)
        this.currentDigest = digest;
      retired ||= value.kind === "retirement" && value.actor === this.endpoint.configuration.actor;
    }
    check?.();
    let current = (await this.view()).devices.find(device => device.current);
    if (retired || current?.state === "retired")
      throw new Error("REPLICA_DEVICE_RETIRED: 本机离线修改已保留，须重新加入");
    if (!current?.watermark && !this.ownUnconfirmed) {
      await this.endpoint.preparePeerHorizon?.();
      await this.publish(
        await this.endpoint.preparePeerWatermark({
          schemaRevision: this.schemaRevision,
          now: Date.now(),
        })
      );
      current = (await this.view()).devices.find(device => device.current);
    }
    return this.position(current);
  }

  private async position(current: ReplicaPeerView["devices"][number] | undefined) {
    // 发送前只需要本机序号上限。发布水位仍由 preparePeerWatermark 核对连续接纳结果。
    const localSequence = this.endpoint.localSequence
      ? await this.endpoint.localSequence()
      : (await this.endpoint.peerPosition()).localSequence;
    // 旧快照可能在本轮接回自身后续事件；已确认的自身水位也证明这些序号早已发布。
    const confirmedSequence =
      current?.state === "active" && current.watermark?.settled
        ? (current.watermark.applied[this.endpoint.configuration.actor] ?? "0")
        : "0";
    return {
      publishedSequence:
        BigInt(confirmedSequence) > BigInt(localSequence) ? confirmedSequence : localSequence,
      complete: this.healthy,
      canPublish: !this.ownUnconfirmed && current?.state !== "retired",
    };
  }

  async after(publishedSequence: string | undefined, indexed = false): Promise<ReplicaPeerView> {
    if (publishedSequence !== undefined) {
      await this.endpoint.preparePeerHorizon?.();
      const record = await this.endpoint.preparePeerWatermark({
        schemaRevision: this.schemaRevision,
        publishedSequence,
        now: Date.now(),
      });
      const confirmed = this.currentDigest === bytesHash(record);
      if (!indexed || !confirmed) await this.publish(record, indexed, confirmed);
    }
    return this.view();
  }

  async retire(actor: string): Promise<ReplicaPeerView> {
    await this.endpoint.preparePeerHorizon?.("records");
    await this.publish(await this.endpoint.retirePeer(actor));
    return this.view();
  }
}
