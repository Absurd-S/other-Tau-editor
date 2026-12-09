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

/** 历史路径与可证明纯新增的旧规则只产生派生视图，原检查点及事件继续保留。 */
export class ReplicaProfileHistory {
  private readonly future = new Map<string, ReplicationProfile>();
  private readonly prior = new Map<
    string,
    { profile: ReplicationProfile; upgrade: ReturnType<typeof prepareReplicaProfileUpgrade> }
  >();
  private readonly profiles: readonly ReplicationProfile[];
  private readonly upgrades: readonly ReturnType<typeof prepareReplicaProfileUpgrade>[];
  constructor(
    private readonly driver: ReplicaDriver,
    private readonly current: ReplicationProfile,
    previous: readonly ReplicationProfile[],
    private readonly codecs: ReplicaCodecs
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
  storedProfile(hash: string): ReplicationProfile {
    const profile =
      this.profiles.find(profile => profile.hash === hash) ??
      this.prior.get(hash)?.profile ??
      this.future.get(hash);
    if (!profile) throw new UnsupportedReplicaProtocol("复制schema缺少显式升级路径，原材料保留");
    return profile;
  }
  get hasFutureSchema(): boolean {
    return this.future.size > 0;
  }
  private schemaDirection(profile: ReplicationProfile) {
    if (this.accepts(profile.hash) || this.future.has(profile.hash) || this.prior.has(profile.hash))
      return "known";
    const forward = classifyReplicaSchemaChange(this.current, profile).kind;
    if (forward === "additive") return "future";
    if (
      forward === "unchanged" ||
      classifyReplicaSchemaChange(profile, this.current).kind === "additive"
    )
      return "prior";
    return "incompatible";
  }
  canReadSchema(profile: ReplicationProfile): boolean {
    return this.schemaDirection(profile) !== "incompatible";
  }
  registerSchema(profile: ReplicationProfile): void {
    const direction = this.schemaDirection(profile);
    if (direction === "known") return;
    if (direction === "incompatible")
      throw new UnsupportedReplicaProtocol(
        "REPLICA_PROTOCOL_EPOCH_REQUIRED: 新规则改变既有存储契约"
      );
    if (direction === "future") this.future.set(profile.hash, profile);
    else {
      const bound = Object.fromEntries(
        Object.entries(this.codecs).map(([name, codec]) => [
          name,
          codec.forProfile?.(this.current, this.codecs) ?? codec,
        ])
      );
      this.prior.set(profile.hash, {
        profile,
        upgrade: prepareReplicaProfileUpgrade(this.driver, profile, this.current, bound),
      });
    }
  }
  frameProfile(bytes: Uint8Array): ReplicationProfile {
    if (!this.upgrades.length && !this.future.size && !this.prior.size) return this.current;
    const value = readObject(JSON.parse(decodeUtf8(bytes)));
    const event = value.kind === "publication" ? readObject(value.event) : value;
    const future = this.future.get(String(event.profile));
    if (future) return future;
    const prior = this.prior.get(String(event.profile));
    if (prior) return prior.profile;
    const profile = this.profiles[this.index(event.profile)];
    if (!profile) throw new UnsupportedReplicaProtocol("复制schema缺失");
    return profile;
  }
  checkpoint(bytes: Uint8Array) {
    const first = this.frameProfile(bytes);
    const prior = this.prior.get(first.hash);
    if (prior) return prior.upgrade.checkpoint(bytes);
    let checkpoint = decodeReplicaCheckpoint(bytes, first);
    for (let index = this.index(first.hash); index < this.upgrades.length; index++) {
      const upgrade = this.upgrades[index];
      if (!upgrade) throw new UnsupportedReplicaProtocol("复制schema升级路径缺失");
      checkpoint = upgrade.checkpoint(encodeReplicaCheckpoint(checkpoint));
    }
    return checkpoint;
  }
  rows(input: unknown, hash: string, checkpoint: string) {
    const prior = this.prior.get(hash);
    if (prior) return prior.upgrade.rows(input, checkpoint);
    const index = this.index(hash);
    const profile = this.profiles[index];
    if (!profile) throw new UnsupportedReplicaProtocol("复制schema缺失");
    let rows = readLogicalRows(input, profile);
    for (const upgrade of this.upgrades.slice(index)) rows = upgrade.rows(rows, checkpoint);
    return rows;
  }
  convert(event: ReplicaEvent, limits: ReplicaDecodeLimits): ReplicaEvent {
    const prior = this.prior.get(event.profile);
    if (prior) {
      const bytes = encodeReplicaEvent(event);
      return prior.upgrade.event(bytes, {
        ...limits,
        maxBytes: Math.max(limits.maxBytes, bytes.byteLength),
      });
    }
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
