import type Database from "better-sqlite3";
import {
  canonicalJson,
  compileReplicationProfile,
  readObject,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { createHash } from "../crypto";
import type { ReplicaRegistration } from "../registration";
import type { ReplicaDataScope } from "../transport";
import { encodeReplicaSchemaHistory } from "../schema-history";

const pathKey = "replica:profile-path";
export type ProfileAnchor = Pick<
  ReplicaRegistration,
  "sourceId" | "generation" | "epoch" | "actor" | "schemaRevision" | "profileHash"
>;
interface ProfilePath {
  readonly version: 1;
  readonly sourceId: string;
  readonly generation: string;
  readonly epoch: string;
  readonly actor: string;
  readonly steps: readonly ReplicaDataScope[];
}
const pathError = () =>
  new Error("REPLICA_PROFILE_PATH_INVALID: 本机规则路径与原登记不符，原材料保留");

/** 安全登记固定原基线；后续规则路径留在同一主库，不改写原登记或启停意图。 */
export function readMainReplicaProfilePath(
  db: Database.Database,
  anchor: ProfileAnchor
): ProfilePath {
  const raw = db
    .prepare(
      "SELECT CASE WHEN length(CAST(value AS BLOB))<=65536 THEN value END AS value FROM schema_meta WHERE key=?"
    )
    .get(pathKey) as { value: string | null } | undefined;
  if (!raw) return parseMainReplicaProfilePath(undefined, anchor);
  if (typeof raw.value !== "string") throw pathError();
  return parseMainReplicaProfilePath(raw.value, anchor);
}

export function parseMainReplicaProfilePath(
  material: string | undefined,
  anchor: ProfileAnchor
): ProfilePath {
  if (material === undefined)
    return {
      version: 1,
      sourceId: anchor.sourceId,
      generation: anchor.generation,
      epoch: anchor.epoch,
      actor: anchor.actor,
      steps: [{ schemaRevision: anchor.schemaRevision, profile: anchor.profileHash }],
    };
  try {
    if (new TextEncoder().encode(material).byteLength > 65536) throw pathError();
    const path = readObject(JSON.parse(material));
    if (
      path.version !== 1 ||
      Object.keys(path).length !== 6 ||
      ["sourceId", "generation", "epoch", "actor"].some(
        name => Reflect.get(path, name) !== Reflect.get(anchor, name)
      ) ||
      !Array.isArray(path.steps) ||
      !path.steps.length
    )
      throw pathError();
    let revision = 0;
    const hashes = new Set<string>();
    for (const input of path.steps) {
      const step = readObject(input);
      if (
        Object.keys(step).length !== 2 ||
        !Number.isSafeInteger(step.schemaRevision) ||
        Number(step.schemaRevision) <= revision ||
        typeof step.profile !== "string" ||
        !/^[0-9a-f]{64}$/.test(step.profile) ||
        hashes.has(step.profile)
      )
        throw pathError();
      revision = Number(step.schemaRevision);
      hashes.add(step.profile);
    }
    const first = path.steps[0];
    if (first.schemaRevision !== anchor.schemaRevision || first.profile !== anchor.profileHash)
      throw pathError();
    return path as unknown as ProfilePath;
  } catch {
    throw pathError();
  }
}

export function rememberMainReplicaProfileStep(
  db: Database.Database,
  anchor: ProfileAnchor,
  profile: ReplicationProfile,
  schemaRevision: number
): void {
  db.transaction(() => {
    const previous = readMainReplicaProfilePath(db, anchor);
    const last = previous.steps.at(-1);
    if (
      !last ||
      !Number.isSafeInteger(schemaRevision) ||
      schemaRevision < last.schemaRevision ||
      (profile.hash !== last.profile &&
        (schemaRevision === last.schemaRevision ||
          previous.steps.some(step => step.profile === profile.hash)))
    )
      throw pathError();
    rememberMainReplicaProfile(db, profile);
    if (profile.hash === last.profile) return;
    const value = canonicalJson({
      ...previous,
      steps: [...previous.steps, { schemaRevision, profile: profile.hash }],
    });
    if (new TextEncoder().encode(value).byteLength > 65536) throw pathError();
    db.prepare(
      "INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).run(pathKey, value, Date.now());
  }).immediate();
}

export async function recoverMainReplicaProfilePath(
  db: Database.Database,
  anchor: ProfileAnchor,
  current: ReplicationProfile,
  schemaRevision: number
): Promise<{ previousProfiles: readonly ReplicationProfile[]; dataScope: ReplicaDataScope }> {
  const path = readMainReplicaProfilePath(db, anchor);
  const last = path.steps.at(-1);
  if (!last || last.profile !== current.hash || last.schemaRevision > schemaRevision)
    throw pathError();
  const previousProfiles: ReplicationProfile[] = [];
  let remaining = 64 * 1024 * 1024;
  for (const step of path.steps.slice(0, -1)) {
    const profile = await recoverMainReplicaProfile(db, step.profile, remaining);
    remaining -= new TextEncoder().encode(canonicalJson(profile.definition)).byteLength;
    previousProfiles.push(profile);
  }
  return {
    previousProfiles,
    dataScope: { schemaRevision: anchor.schemaRevision, profile: anchor.profileHash },
  };
}

export async function describeMainReplicaSchemaHistory(
  db: Database.Database,
  anchor: ProfileAnchor,
  current: ReplicationProfile,
  schemaRevision: number
) {
  const path = readMainReplicaProfilePath(db, anchor);
  const history = await recoverMainReplicaProfilePath(db, anchor, current, schemaRevision);
  if (path.steps.length === 1) return;
  return encodeReplicaSchemaHistory({
    source: anchor.sourceId,
    epoch: anchor.epoch,
    steps: path.steps.map((step, index) => ({
      schemaRevision: index === path.steps.length - 1 ? schemaRevision : step.schemaRevision,
      profile: history.previousProfiles[index] ?? current,
    })),
  });
}

const key = (hash: string) => {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("REPLICA_PROFILE_MATERIAL_DAMAGED: 指纹无效");
  return `replica:definition:${hash}`;
};
const damaged = () =>
  new Error("REPLICA_PROFILE_MATERIAL_DAMAGED: 旧结构与声明见证损坏，原队列保留");

/** 每个指纹的原定义只保全一次，后续结构变化不能覆盖旧迁移输入。 */
export function rememberMainReplicaProfile(db: Database.Database, profile: ReplicationProfile) {
  if (!profile.definition) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 缺少结构与声明见证");
  const material = canonicalJson(profile.definition);
  if (new TextEncoder().encode(material).byteLength > 64 * 1024 * 1024)
    throw new Error("REPLICA_PROFILE_MATERIAL_CAPACITY: 结构见证超过保存预算，原队列保留");
  db.prepare(
    "INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING"
  ).run(key(profile.hash), material, Date.now());
}

export async function recoverMainReplicaProfile(
  db: Database.Database,
  hash: string,
  maxBytes = 64 * 1024 * 1024
): Promise<ReplicationProfile> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw damaged();
  const name = key(hash);
  const raw = db
    .transaction(() => {
      const length = db
        .prepare("SELECT length(CAST(value AS BLOB)) FROM schema_meta WHERE key=?")
        .pluck()
        .get(name) as number | bigint | undefined;
      if (length === undefined)
        throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 旧结构与声明见证缺失，原队列保留");
      if (BigInt(length) < 1n || BigInt(length) > BigInt(maxBytes))
        throw new Error("REPLICA_PROFILE_MATERIAL_CAPACITY: 旧结构见证超过读取预算，原队列保留");
      return db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(name);
    })
    .deferred();
  try {
    if (typeof raw !== "string") throw damaged();
    const definition = readObject(JSON.parse(raw));
    if (
      definition.version !== 1 ||
      !Array.isArray(definition.catalog) ||
      Object.keys(definition).some(key => !["version", "catalog", "policies"].includes(key))
    )
      throw damaged();
    const policies = readObject(definition.policies);
    const profile = await compileReplicationProfile(
      definition.catalog as NonNullable<ReplicationProfile["definition"]>["catalog"],
      policies as NonNullable<ReplicationProfile["definition"]>["policies"],
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    if (profile.hash !== hash) throw damaged();
    return profile;
  } catch {
    throw damaged();
  }
}
