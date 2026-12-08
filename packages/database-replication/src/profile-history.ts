import {
  classifyReplicaSchemaChange,
  decodeReplicaCheckpoint,
  decodeReplicaEvent,
  encodeReplicaCheckpoint,
  encodeReplicaEvent,
  readLogicalRows,
  readObject,
  UnsupportedReplicaProtocol,
  type ReplicaCodecs,
  type ReplicaDecodeLimits,
  type ReplicaEvent,
  type Mutation,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { decodeUtf8 } from "./bytes";
import type { ReplicaDriver } from "./driver";
import { prepareReplicaProfileUpgrade } from "./profile-upgrade";

/** 显式顺序的历史规则只生成派生视图，原检查点及事件仍作为发件原件保留。 */
export class ReplicaProfileHistory {
  private readonly future = new Map<string, ReplicationProfile>();
  private readonly profiles: readonly ReplicationProfile[];
  private readonly upgrades: readonly ReturnType<typeof prepareReplicaProfileUpgrade>[];
  constructor(
    driver: ReplicaDriver,
    private readonly current: ReplicationProfile,
    previous: readonly ReplicationProfile[],
    codecs: ReplicaCodecs
  ) {
    this.profiles = [...previous, current];
    if (new Set(this.profiles.map(profile => profile.hash)).size !== this.profiles.length)
      throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 历史规则路径重复");
    this.upgrades = previous.map((profile, index) => {
      const next = this.profiles[index + 1];
      if (!next) throw new Error("REPLICA_PROFILE_MIGRATION_REQUIRED: 历史规则路径缺失");
      const bound = Object.fromEntries(
        Object.entries(codecs).map(([name, codec]) => [
          name,
          codec.forProfile?.(next, codecs) ?? codec,
        ])
      );
      return prepareReplicaProfileUpgrade(driver, profile, next, bound);
    });
  }
  private index(hash: unknown): number {
    const index = this.profiles.findIndex(profile => profile.hash === hash);
    if (index < 0) throw new UnsupportedReplicaProtocol("复制schema缺少显式升级路径，原材料保留");
    return index;
  }
  accepts(hash: string): boolean {
    return this.profiles.some(profile => profile.hash === hash);
  }
  get hasFutureSchema(): boolean {
    return this.future.size > 0;
  }
  registerFuture(profile: ReplicationProfile): void {
    if (this.accepts(profile.hash)) return;
    if (classifyReplicaSchemaChange(this.current, profile).kind !== "additive")
      throw new UnsupportedReplicaProtocol(
        "REPLICA_PROTOCOL_EPOCH_REQUIRED: 新规则改变既有存储契约"
      );
    this.future.set(profile.hash, profile);
  }
  frameProfile(bytes: Uint8Array): ReplicationProfile {
    if (!this.upgrades.length && !this.future.size) return this.current;
    const value = readObject(JSON.parse(decodeUtf8(bytes)));
    const event = value.kind === "publication" ? readObject(value.event) : value;
    const future = this.future.get(String(event.profile));
    if (future) return future;
    const profile = this.profiles[this.index(event.profile)];
    if (!profile) throw new UnsupportedReplicaProtocol("复制schema缺失");
    return profile;
  }
  checkpoint(bytes: Uint8Array) {
    const first = this.frameProfile(bytes);
    let checkpoint = decodeReplicaCheckpoint(bytes, first);
    for (let index = this.index(first.hash); index < this.upgrades.length; index++) {
      const upgrade = this.upgrades[index];
      if (!upgrade) throw new UnsupportedReplicaProtocol("复制schema升级路径缺失");
      checkpoint = upgrade.checkpoint(encodeReplicaCheckpoint(checkpoint));
    }
    return checkpoint;
  }
  rows(input: unknown, hash: string, checkpoint: string) {
    const index = this.index(hash);
    const profile = this.profiles[index];
    if (!profile) throw new UnsupportedReplicaProtocol("复制schema缺失");
    let rows = readLogicalRows(input, profile);
    for (const upgrade of this.upgrades.slice(index)) rows = upgrade.rows(rows, checkpoint);
    return rows;
  }
  convert(event: ReplicaEvent, limits: ReplicaDecodeLimits): ReplicaEvent {
    if (this.future.has(event.profile)) {
      return {
        ...event,
        profile: this.current.hash,
        mutations: event.mutations.flatMap<Mutation>(mutation => {
          const table = this.current.tables.find(table => table.name === mutation.row.table);
          if (!table) return [];
          if (mutation.kind === "delete") return [mutation];
          const fields = Object.fromEntries(
            Object.entries(mutation.fields).filter(([id]) =>
              table.fields.some(field => field.id === id)
            )
          );
          return mutation.kind === "update" && !Object.keys(fields).length
            ? []
            : [{ ...mutation, fields }];
        }),
      };
    }
    for (const upgrade of this.upgrades.slice(this.index(event.profile))) {
      const bytes = encodeReplicaEvent(event);
      event = upgrade.event(bytes, {
        ...limits,
        maxBytes: Math.max(limits.maxBytes, bytes.byteLength),
      });
    }
    return event;
  }
  event(bytes: Uint8Array, limits: ReplicaDecodeLimits): ReplicaEvent {
    return this.convert(decodeReplicaEvent(bytes, this.frameProfile(bytes), limits), limits);
  }
}
