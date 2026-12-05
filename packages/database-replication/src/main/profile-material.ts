import type Database from "better-sqlite3";
import {
  canonicalJson,
  compileReplicationProfile,
  readObject,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { createHash } from "../crypto";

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
