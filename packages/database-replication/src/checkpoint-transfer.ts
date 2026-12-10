import { Buffer, encodeUtf8, decodeUtf8 } from "./bytes";
import { createHash } from "./crypto";
import {
  publishReplicaCheckpointRow,
  receiveReplicaCheckpointRow,
  verifyReplicaFieldClosure,
  ReplicaFieldWaiting,
} from "./large-field-transport";
import { replicaFieldRoots, deflateReplicaFields, replicaFieldChunkBytes } from "./large-field";
import {
  canonicalJson,
  decodeReplicaCheckpoint,
  readLogicalRows,
  readObject,
  readReplicaCheckpointIdentity,
} from "@tau/db-schema/replication";
import type { ReplicaCheckpointSource, ReplicationProfile } from "@tau/db-schema/replication";
import type { ReplicaObjectProvider } from "./transport";
import { replicaObjectExists, libraryObjectRoot, schemaHistoryObjectName } from "./objects";
import { decodeReplicaSchemaHistory, type ReplicaSchemaStep } from "./schema-history";
import type { ReplicaRegistration } from "./registration";

export type ReplicaJoinOrigin = Pick<
  ReplicaRegistration,
  "sourceId" | "epoch" | "profileHash" | "schemaRevision" | "dataScope" | "schemaHistory"
>;

export function replicaCheckpointPrefix(
  libraryRoot: string,
  scope: { schemaRevision: number; profile: string },
  protocolEpoch?: number
) {
  return `${libraryRoot}data/${protocolEpoch === 3 ? "epoch-3/checkpoints/" : ""}${scope.schemaRevision}/${scope.profile}/`;
}

export async function readReplicaJoinCheckpoint(
  provider: Pick<ReplicaObjectProvider, "get">,
  origin: ReplicaJoinOrigin,
  current: ReplicationProfile,
  schemaRevision: number,
  protocolEpoch?: number
): Promise<ReplicaCheckpointSource> {
  const scope = origin.dataScope ?? {
    schemaRevision: origin.schemaRevision,
    profile: origin.profileHash,
  };
  let profileHistory: readonly ReplicaSchemaStep[];
  if (origin.schemaHistory) {
    const bytes = await provider.get(
      schemaHistoryObjectName(origin.sourceId, origin.epoch, origin.schemaHistory)
    );
    if (!bytes) throw new Error("REPLICA_SCHEMA_HISTORY_MISSING: 配对规则见证尚未到齐，原候选保留");
    profileHistory = decodeReplicaSchemaHistory(bytes, origin.schemaHistory, {
      source: origin.sourceId,
      epoch: origin.epoch,
      origin: scope,
      target: { schemaRevision: origin.schemaRevision, profile: origin.profileHash },
    }).steps;
    const last = profileHistory.at(-1);
    if (!last || last.schemaRevision > schemaRevision)
      throw new Error("REPLICA_PROFILE_CHANGED: 配对结构比当前软件更新");
    if (last.profile.hash !== current.hash) {
      if (last.schemaRevision >= schemaRevision)
        throw new Error("REPLICA_PROFILE_CHANGED: 当前结构与配对不符");
      profileHistory = [...profileHistory, { schemaRevision, profile: current }];
    }
  } else {
    if (
      scope.profile !== current.hash ||
      origin.profileHash !== current.hash ||
      origin.schemaRevision > schemaRevision
    )
      throw new Error("REPLICA_SCHEMA_HISTORY_MISSING: 旧配对缺少原规则见证，原请求与候选保留");
    profileHistory = [{ schemaRevision: scope.schemaRevision, profile: current }];
  }
  const first = profileHistory[0];
  if (!first || first.profile.hash !== scope.profile)
    throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 原基线规则不符");
  const libraryRoot = libraryObjectRoot(origin.sourceId, origin.epoch);
  const prefix = replicaCheckpointPrefix(libraryRoot, scope, protocolEpoch);
  const v3 = protocolEpoch === 3 && (await provider.get(`${prefix}checkpoint.json`));
  const checkpoint = await readReplicaCheckpoint(
    provider,
    v3 ? prefix : replicaCheckpointPrefix(libraryRoot, scope),
    first.profile,
    v3 ? libraryRoot : undefined
  );
  if (v3)
    await assertReplicaPriorCheckpoint(
      provider,
      replicaCheckpointPrefix(libraryRoot, scope),
      checkpoint
    );
  if (checkpoint.header.source !== origin.sourceId || checkpoint.header.epoch !== origin.epoch)
    throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 原基线不属于配对资料库");
  return { ...checkpoint, profileHistory };
}

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_PART_BYTES = 16 * 1024 * 1024;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const encode = (value: unknown) => encodeUtf8(canonicalJson(value));
type Part = { hash: string; rows: number; bytes: number };

export interface ReplicaCheckpointPublicationReceipt {
  readonly version: 1;
  readonly prefixHash: string;
  readonly headerHash: string;
  readonly rowCount: number;
  readonly manifestHash: string;
}
export function readReplicaCheckpointPublicationReceipt(
  value: unknown
): ReplicaCheckpointPublicationReceipt | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    ![record.prefixHash, record.headerHash, record.manifestHash].every(
      hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)
    ) ||
    typeof record.rowCount !== "number" ||
    !Number.isSafeInteger(record.rowCount) ||
    record.rowCount < 0
  )
    return;
  return {
    version: 1,
    prefixHash: record.prefixHash as string,
    headerHash: record.headerHash as string,
    rowCount: record.rowCount,
    manifestHash: record.manifestHash as string,
  };
}
export function replicaCheckpointReceiptMatchesSource(
  receipt: ReplicaCheckpointPublicationReceipt,
  source: Pick<ReplicaCheckpointSource, "header" | "rowCount">
): boolean {
  return receipt.headerHash === hash(encode(source.header)) && receipt.rowCount === source.rowCount;
}

export async function reuseReplicaCheckpointPublication(
  provider: ReplicaObjectProvider,
  prefix: string,
  source: Pick<ReplicaCheckpointSource, "header" | "rowCount">,
  input: ReplicaCheckpointPublicationReceipt,
  check: () => void = () => undefined,
  fieldLibraryRoot?: string
): Promise<boolean> {
  if (source.header.rows.length || !Number.isSafeInteger(source.rowCount) || source.rowCount < 0)
    throw new Error("检查点发布头无效");
  const receipt = readReplicaCheckpointPublicationReceipt(input);
  if (
    !receipt ||
    receipt.prefixHash !== hash(encodeUtf8(prefix)) ||
    !replicaCheckpointReceiptMatchesSource(receipt, source)
  )
    return false;
  check();
  const bytes = await provider.get(`${prefix}checkpoint.json`);
  check();
  if (!bytes) return false;
  const manifest = readManifest(bytes);
  if (
    hash(bytes) !== receipt.manifestHash ||
    canonicalJson(manifest.header) !== canonicalJson(source.header) ||
    manifest.rowCount !== source.rowCount
  )
    throw new Error("不可变检查点发布回执与原清单冲突，原材料保留");
  for (let offset = 0; offset < manifest.parts.length; offset += 4) {
    check();
    const present = await Promise.all(
      manifest.parts
        .slice(offset, offset + 4)
        .map(part => replicaObjectExists(provider, `${prefix}checkpoint-parts/${part.hash}.bin`))
    );
    check();
    if (present.some(value => !value)) return false;
  }
  if (manifest.fieldRoots.length && !fieldLibraryRoot)
    throw new Error("REPLICA_FIELD_SCOPE_INVALID");
  for (const root of manifest.fieldRoots) {
    check();
    try {
      await verifyReplicaFieldClosure(provider, fieldLibraryRoot!, root);
    } catch (error) {
      if (error instanceof ReplicaFieldWaiting) return false;
      throw error;
    }
  }
  const confirmed = await provider.get(`${prefix}checkpoint.json`);
  check();
  if (!confirmed) return false;
  if (confirmed.length !== bytes.length || hash(confirmed) !== receipt.manifestHash)
    throw new Error("不可变检查点发布回执与原清单冲突，原材料保留");
  return true;
}

export async function assertReplicaPriorCheckpoint(
  provider: Pick<ReplicaObjectProvider, "get">,
  prefix: string,
  current: Pick<ReplicaCheckpointSource, "header" | "rowCount">
) {
  const original = await provider.get(`${prefix}checkpoint.json`);
  if (!original) return false;
  const prior = readManifest(original);
  if (
    prior.fieldRoots.length ||
    prior.rowCount !== current.rowCount ||
    canonicalJson(prior.header) !== canonicalJson(current.header)
  )
    throw new Error("REPLICA_FIELD_ORIGIN_MISMATCH: 旧轨检查点与新基线不符");
  return true;
}

export async function readReplicaCheckpointHeader(
  provider: Pick<ReplicaObjectProvider, "get">,
  prefix: string
) {
  const bytes = await provider.get(`${prefix}checkpoint.json`);
  if (!bytes) throw new Error("检查点清单缺失，原材料保留");
  const manifest = readManifest(bytes),
    header = { ...readReplicaCheckpointIdentity(encode(manifest.header)), rows: [] };
  if (canonicalJson(header) !== canonicalJson(manifest.header)) throw new Error("检查点清单头无效");
  return { header, rowCount: manifest.rowCount };
}

export async function readReplicaCheckpointPartNames(
  provider: Pick<ReplicaObjectProvider, "get">,
  prefix: string,
  header: ReplicaCheckpointSource["header"],
  rowCount: number
): Promise<readonly string[]> {
  const bytes = await provider.get(`${prefix}checkpoint.json`);
  if (!bytes) throw new Error("检查点身份锚点缺失，原材料保留");
  const manifest = readManifest(bytes);
  if (canonicalJson(manifest.header) !== canonicalJson(header) || manifest.rowCount !== rowCount)
    throw new Error("REPLICA_ROLLUP_INVALID: 原基线分片范围不符");
  return manifest.parts.map(part => `${prefix}checkpoint-parts/${part.hash}.bin`);
}

function readManifest(bytes: Uint8Array) {
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error("检查点清单超出接纳预算");
  const value = readObject(JSON.parse(decodeUtf8(bytes)));
  if (value.format !== "checkpoint-pages-v1") throw new Error("检查点格式不兼容，请升级软件");
  if (
    typeof value.rowCount !== "number" ||
    !Number.isSafeInteger(value.rowCount) ||
    value.rowCount < 0 ||
    !Array.isArray(value.parts)
  )
    throw new Error("检查点清单头无效");
  const parts: Part[] = value.parts.map(input => {
    const part = readObject(input);
    if (
      typeof part.hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(part.hash) ||
      typeof part.rows !== "number" ||
      !Number.isSafeInteger(part.rows) ||
      part.rows < 1 ||
      part.rows > 1000 ||
      typeof part.bytes !== "number" ||
      !Number.isSafeInteger(part.bytes) ||
      part.bytes < 1 ||
      part.bytes > MAX_PART_BYTES
    )
      throw new Error("检查点分页描述无效");
    return { hash: part.hash, rows: part.rows, bytes: part.bytes };
  });
  if (
    new Set(parts.map(part => part.hash)).size !== parts.length ||
    parts.reduce((count, part) => count + part.rows, 0) !== value.rowCount
  )
    throw new Error("检查点分页重复或行数不一致");
  const fieldRoots = value.fieldRoots === undefined ? [] : value.fieldRoots;
  if (
    !Array.isArray(fieldRoots) ||
    fieldRoots.some(
      (r, i) =>
        typeof r !== "string" || !/^[a-f0-9]{64}$/.test(r) || (i > 0 && r <= fieldRoots[i - 1])
    )
  )
    throw new Error("REPLICA_FIELD_INVALID");
  return {
    header: value.header,
    rowCount: value.rowCount,
    parts,
    fieldRoots: fieldRoots as string[],
  };
}

export async function publishReplicaCheckpoint(
  provider: ReplicaObjectProvider,
  prefix: string,
  source: ReplicaCheckpointSource,
  fieldLibraryRoot?: string
): Promise<ReplicaCheckpointPublicationReceipt> {
  if (source.header.rows.length || !Number.isSafeInteger(source.rowCount) || source.rowCount < 0)
    throw new Error("检查点发布头无效");
  const existingBytes = await provider.get(`${prefix}checkpoint.json`);
  const existing = existingBytes && readManifest(existingBytes);
  if (
    existing &&
    (existing.rowCount !== source.rowCount ||
      canonicalJson(existing.header) !== canonicalJson(source.header))
  )
    throw new Error("不可变检查点清单与原基线冲突，原材料保留");
  const parts: Part[] = [];
  const fieldRoots = new Set<string>();
  let count = 0,
    fragments: Uint8Array[] = [],
    length = 2,
    partRows = 0,
    groupRows = 0;
  const flush = async () => {
    if (!partRows) return;
    const bytes = Buffer.concat([Buffer.from("["), ...fragments, Buffer.from("]")], length),
      digest = hash(bytes);
    const part = { hash: digest, rows: partRows, bytes: bytes.length };
    if (
      existing &&
      (!existing.parts[parts.length] ||
        canonicalJson(existing.parts[parts.length]) !== canonicalJson(part))
    )
      throw new Error("不可变检查点分页与原基线冲突，原材料保留");
    const name = `${prefix}checkpoint-parts/${digest}.bin`;
    if (!(await replicaObjectExists(provider, name))) await provider.putImmutable(name, bytes);
    parts.push(part);
    fragments = [];
    length = 2;
    partRows = 0;
  };
  for await (const rows of source.pages) {
    if (!rows.length || rows.length > 1000) throw new Error("检查点发布分页无效");
    count += rows.length;
    if (count > source.rowCount) throw new Error("检查点发布行数超出声明");
    for (const row of rows) {
      const raw = encode(row);
      const bytes =
        fieldLibraryRoot && raw.length > replicaFieldChunkBytes
          ? await publishReplicaCheckpointRow(provider, fieldLibraryRoot, raw)
          : raw;
      if (bytes !== raw) for (const root of replicaFieldRoots(bytes)) fieldRoots.add(root);
      if (bytes.length + 2 > MAX_PART_BYTES) throw new Error("单条检查点记录超出接纳预算");
      if (partRows && length + 1 + bytes.length > MAX_PART_BYTES) await flush();
      if (partRows) {
        fragments.push(Buffer.from(","));
        length++;
      }
      fragments.push(bytes);
      length += bytes.length;
      partRows++;
      // 保持既有行边界，内部SQL分页变化不能改变同一检查点的不可变清单。
      if (++groupRows === 500) {
        await flush();
        groupRows = 0;
      }
    }
  }
  if (count !== source.rowCount) throw new Error("检查点发布分页不完整");
  await flush();
  const manifest = encode({
    format: "checkpoint-pages-v1",
    ...(fieldRoots.size ? { fieldRoots: [...fieldRoots].sort() } : {}),
    header: source.header,
    rowCount: source.rowCount,
    parts,
  });
  if (manifest.length > MAX_MANIFEST_BYTES) throw new Error("检查点清单超出接纳预算");
  if (existingBytes) {
    const confirmed = await provider.get(`${prefix}checkpoint.json`);
    if (
      !Buffer.from(existingBytes).equals(Buffer.from(manifest)) ||
      (confirmed && !Buffer.from(confirmed).equals(Buffer.from(manifest)))
    )
      throw new Error("不可变检查点清单内容冲突，原材料保留");
    if (!confirmed) await provider.putImmutable(`${prefix}checkpoint.json`, manifest);
  } else await provider.putImmutable(`${prefix}checkpoint.json`, manifest);
  const confirmed = await provider.get(`${prefix}checkpoint.json`);
  if (!confirmed || !Buffer.from(confirmed).equals(Buffer.from(manifest)))
    throw new Error("检查点发布清单尚未确认，原材料保留");
  return {
    version: 1,
    prefixHash: hash(encodeUtf8(prefix)),
    headerHash: hash(encode(source.header)),
    rowCount: source.rowCount,
    manifestHash: hash(manifest),
  };
}

export async function readReplicaCheckpoint(
  provider: Pick<ReplicaObjectProvider, "get">,
  prefix: string,
  profile: ReplicationProfile,
  fieldLibraryRoot?: string
): Promise<ReplicaCheckpointSource> {
  const bytes = await provider.get(`${prefix}checkpoint.json`);
  if (!bytes) throw new Error("检查点清单缺失或超出预算");
  const value = readManifest(bytes);
  const header = decodeReplicaCheckpoint(encode(value.header), profile);
  if (header.rows.length) throw new Error("检查点清单头无效");
  const parts = value.parts;
  if (value.fieldRoots.length && !fieldLibraryRoot) throw new Error("REPLICA_FIELD_SCOPE_INVALID");
  return {
    header,
    rowCount: value.rowCount,
    pages: (async function* () {
      const declared = new Set(value.fieldRoots),
        seen = new Set<string>();
      for (const part of parts) {
        const bytes = await provider.get(`${prefix}checkpoint-parts/${part.hash}.bin`);
        if (!bytes || bytes.length !== part.bytes || hash(bytes) !== part.hash)
          throw new Error("检查点分页校验失败，已接纳数据保持可恢复");
        const input: unknown = JSON.parse(decodeUtf8(bytes));
        if (!Array.isArray(input) || input.length !== part.rows)
          throw new Error("检查点分页行数不匹配");
        if (!fieldLibraryRoot) {
          yield readLogicalRows(input, profile);
          continue;
        }
        let pending: unknown[] = [];
        for (const row of input) {
          const raw = encode(row);
          if (
            raw.length > replicaFieldChunkBytes &&
            deflateReplicaFields(raw, () => undefined) !== raw
          )
            throw new Error("REPLICA_FIELD_INVALID: 新基线不能内联大字段");
          const roots = replicaFieldRoots(raw);
          for (const root of roots) {
            if (!declared.has(root)) throw new Error("REPLICA_FIELD_INVALID");
            seen.add(root);
          }
          if (!roots.length) {
            pending.push(row);
            continue;
          }
          if (pending.length) {
            yield readLogicalRows(pending, profile);
            pending = [];
          }
          const restored = await receiveReplicaCheckpointRow(provider, fieldLibraryRoot, raw);
          yield readLogicalRows([JSON.parse(decodeUtf8(restored))], profile);
        }
        if (pending.length) yield readLogicalRows(pending, profile);
      }
      if (seen.size !== declared.size) throw new Error("REPLICA_FIELD_INVALID");
    })(),
  };
}
