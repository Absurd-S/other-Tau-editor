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

  private async publish(bytes: Uint8Array): Promise<void> {
    const name = this.name(bytes),
      hash = bytesHash(bytes);
    let saved = await this.provider.get(name);
    if (!saved) {
      await this.provider.putImmutable(name, bytes);
      saved = await this.provider.get(name);
    }
    if (!saved || bytesHash(saved) !== hash)
      throw new Error("REPLICA_PEER_INVALID: 设备声明尚未确认");
    await this.endpoint.confirmPeer(hash);
  }

  async view(): Promise<ReplicaPeerView> {
    const view = await this.endpoint.peerView();
    return { ...view, verified: view.verified && this.healthy };
  }

  async before(): Promise<{ publishedSequence: string; canPublish: boolean }> {
    this.healthy = true;
    this.ownUnconfirmed = false;
    const names = await this.names(this.root);
    for (let offset = 0; offset < names.length; offset += 128) {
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
      for (const { name, parts } of batch) {
        if (!parts?.[1] || !parts[2]) {
          this.healthy = false;
          continue;
        }
        const own = parts[1] === this.actorHash,
          digest = parts[2];
        const receipt = known.get(digest);
        if (receipt) {
          if (
            receipt.status === "invalid" ||
            !receipt.actor ||
            bytesHash(Buffer.from(receipt.actor)) !== parts[1]
          ) {
            this.healthy = false;
            if (own) this.ownUnconfirmed = true;
          }
          continue;
        }
        const bytes = await this.provider.get(name);
        if (!bytes || bytesHash(bytes) !== digest) {
          this.healthy = false;
          if (own) this.ownUnconfirmed = true;
          continue;
        }
        let valid = false;
        try {
          valid = bytesHash(Buffer.from(decodeReplicaPeerRecord(bytes).actor)) === parts[1];
        } catch {
          await this.endpoint.receivePeer(bytes);
        }
        if (!valid || (await this.endpoint.receivePeer(bytes)) !== "known") {
          this.healthy = false;
          if (own) this.ownUnconfirmed = true;
        }
      }
    }
    let retired = false;
    for (const record of await this.endpoint.peerRecords()) {
      await this.publish(record);
      const value = decodeReplicaPeerRecord(record);
      retired ||= value.kind === "retirement" && value.actor === this.endpoint.configuration.actor;
    }
    let current = (await this.endpoint.peerView()).devices.find(device => device.current);
    if (retired || current?.state === "retired")
      throw new Error("REPLICA_DEVICE_RETIRED: 本机离线修改已保留，须重新加入");
    if (!current?.watermark && !this.ownUnconfirmed) {
      await this.publish(
        await this.endpoint.preparePeerWatermark({
          schemaRevision: this.schemaRevision,
          now: Date.now(),
        })
      );
      current = (await this.endpoint.peerView()).devices.find(device => device.current);
    }
    const position = await this.endpoint.peerPosition();
    // 旧快照可能在本轮接回自身后续事件；已确认的自身水位也证明这些序号早已发布。
    const confirmedSequence =
      current?.state === "active" && current.watermark?.settled
        ? (current.watermark.applied[this.endpoint.configuration.actor] ?? "0")
        : "0";
    return {
      publishedSequence:
        BigInt(confirmedSequence) > BigInt(position.localSequence)
          ? confirmedSequence
          : position.localSequence,
      canPublish: !this.ownUnconfirmed && current?.state !== "retired",
    };
  }

  async after(publishedSequence: string | undefined): Promise<ReplicaPeerView> {
    if (publishedSequence !== undefined)
      await this.publish(
        await this.endpoint.preparePeerWatermark({
          schemaRevision: this.schemaRevision,
          publishedSequence,
          now: Date.now(),
        })
      );
    return this.view();
  }

  async retire(actor: string): Promise<ReplicaPeerView> {
    await this.publish(await this.endpoint.retirePeer(actor));
    return this.view();
  }
}
