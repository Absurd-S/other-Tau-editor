import {
  canonicalJson,
  readObject,
  readText,
  readReplicaCheckpointIdentity,
  readReplicaAppliedVector,
  assertCounter,
  type ReplicaCheckpoint,
} from "@tau/db-schema/replication";
import { isReplicaBytes, Buffer, decodeUtf8, encodeUtf8 } from "./bytes";
import { bytesHash, libraryObjectRoot } from "./objects";
import { decodeStoredPayload, encodeStoredPayload } from "./stored-payload";
import type { ReplicaObjectProvider } from "./transport";
import * as encoding from "lib0/encoding";
import { decodeStoredKey, StoredValueReader } from "./stored-values";
import { replicaFieldChunkBytes, deflateReplicaFields } from "./large-field";
import {
  publishReplicaFieldClosure,
  replicaFieldObjectName,
  replicaTransferFieldRoots,
  receiveReplicaFieldClosure,
  verifyReplicaFieldClosure,
  type ReplicaFieldObjects,
} from "./large-field-transport";
export type { ReplicaFieldObjects } from "./large-field-transport";

const MANIFEST_BYTES = 4 * 1024 * 1024;
const PAGE_BYTES = 65 * 1024 * 1024;
const WIRE_PAGE_BYTES = 128 * 1024 * 1024;
export const REPLICA_ROLLUP_SECTIONS = [
  "anchor",
  "profiles",
  "current",
  "origins",
  "metadata",
  "frames",
] as const;
const kinds = REPLICA_ROLLUP_SECTIONS;
export type ReplicaRollupSection = (typeof kinds)[number];
export interface ReplicaRollupPart {
  readonly kind: ReplicaRollupSection;
  readonly hash: string;
  readonly items: number;
  readonly rawBytes: number;
  readonly bytes: number;
}
export interface ReplicaRollupHeader {
  readonly format: "tau-replica-rollup";
  readonly version: 1;
  readonly protocolEpoch: number;
  readonly source: string;
  readonly epoch: string;
  readonly schemaRevision: number;
  readonly original: ReplicaCheckpoint;
  readonly current: ReplicaCheckpoint;
  readonly baselineRowCount: number;
  readonly currentRowCount: number;
  readonly profiles: readonly string[];
  readonly covered: Readonly<Record<string, string>>;
  readonly clock: string;
}
export interface ReplicaRollupManifest extends ReplicaRollupHeader {
  readonly fieldRoots?: readonly string[];
  readonly parts: readonly ReplicaRollupPart[];
}
export interface ReplicaRollupSource {
  readonly fieldObjects?: Pick<ReplicaFieldObjects, "readFieldObject">;
  close?(): void | Promise<void>;
  readonly header: ReplicaRollupHeader;
  pages(kind: ReplicaRollupSection): AsyncIterable<readonly Uint8Array[]>;
  check(): void;
}
export interface VerifiedReplicaRollup {
  fields?(item: Uint8Array, kind: ReplicaRollupSection, local?: ReplicaFieldObjects): Promise<void>;
  frameProtocolEpoch?(frame: Uint8Array): Promise<number>;
  readonly id: string;
  readonly manifest: ReplicaRollupManifest;
  parts(kind: ReplicaRollupSection): AsyncIterable<{
    readonly part: ReplicaRollupPart;
    readonly bytes: Uint8Array;
  }>;
  pages(kind: ReplicaRollupSection): AsyncIterable<readonly Uint8Array[]>;
}
const invalid = (): never => {
  throw new Error("REPLICA_ROLLUP_INVALID: 滚动材料不完整或已损坏，原输入保留");
};
const digest = (value: unknown): string => {
  const text = readText(value);
  if (!/^[a-f0-9]{64}$/.test(text)) return invalid();
  return text;
};
function count(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max)
    return invalid();
  return value;
}
function checkpoint(value: unknown): ReplicaCheckpoint {
  const input = readObject(value),
    bytes = encodeUtf8(canonicalJson(input));
  const header = { ...readReplicaCheckpointIdentity(bytes), rows: [] };
  if (
    !Array.isArray(input.rows) ||
    input.rows.length ||
    canonicalJson(header) !== canonicalJson(input)
  )
    return invalid();
  return header;
}
export function decodeReplicaRollupManifest(
  bytes: Uint8Array,
  expected: {
    id: string;
    source: string;
    epoch: string;
    protocolEpoch: number;
    compatibleReadEpochs?: readonly number[];
  }
): ReplicaRollupManifest {
  if (bytes.byteLength > MANIFEST_BYTES || bytesHash(bytes) !== expected.id) return invalid();
  const text = decodeUtf8(bytes),
    input = readObject(JSON.parse(text));
  if (
    input.format !== "tau-replica-rollup" ||
    input.version !== 1 ||
    input.source !== expected.source ||
    input.epoch !== expected.epoch ||
    (input.protocolEpoch !== expected.protocolEpoch &&
      !expected.compatibleReadEpochs?.includes(Number(input.protocolEpoch))) ||
    count(input.protocolEpoch) < 2 ||
    count(input.schemaRevision) < 1 ||
    !Array.isArray(input.profiles) ||
    !Array.isArray(input.parts)
  )
    return invalid();
  const original = checkpoint(input.original),
    current = checkpoint(input.current);
  const profiles = input.profiles.map(digest);
  if (
    profiles.length < 1 ||
    new Set(profiles).size !== profiles.length ||
    !profiles.includes(original.profile) ||
    profiles.at(-1) !== current.profile ||
    original.id !== current.id ||
    [original, current].some(
      header => header.source !== expected.source || header.epoch !== expected.epoch
    )
  )
    return invalid();
  assertCounter(input.clock, true);
  const parts: ReplicaRollupPart[] = input.parts.map(value => {
    const part = readObject(value);
    if (!kinds.includes(part.kind as ReplicaRollupSection)) return invalid();
    const result: ReplicaRollupPart = {
      kind: part.kind as ReplicaRollupSection,
      hash: digest(part.hash),
      items: count(part.items, 1000),
      rawBytes: count(part.rawBytes, PAGE_BYTES),
      bytes: count(part.bytes, WIRE_PAGE_BYTES),
    };
    if (
      !result.items ||
      !result.rawBytes ||
      !result.bytes ||
      canonicalJson(result) !== canonicalJson(part)
    )
      return invalid();
    return result;
  });
  if (new Set(parts.map(part => `${part.kind}:${part.hash}`)).size !== parts.length)
    return invalid();
  const declared = input.fieldRoots;
  if (
    declared !== undefined &&
    (input.protocolEpoch !== 3 ||
      !Array.isArray(declared) ||
      !declared.length ||
      declared.some((h, i) => digest(h) !== h || (i > 0 && h <= declared[i - 1])))
  )
    return invalid();
  const manifest: ReplicaRollupManifest = {
    format: "tau-replica-rollup",
    version: 1,
    protocolEpoch: count(input.protocolEpoch),
    source: expected.source,
    epoch: expected.epoch,
    schemaRevision: Number(input.schemaRevision),
    original,
    current,
    baselineRowCount: count(input.baselineRowCount),
    currentRowCount: count(input.currentRowCount),
    profiles,
    covered: readReplicaAppliedVector(input.covered),
    clock: input.clock as string,
    ...(declared ? { fieldRoots: declared as string[] } : {}),
    parts,
  };
  if (
    parts.filter(part => part.kind === "anchor").reduce((sum, part) => sum + part.items, 0) !== 1 ||
    parts.filter(part => part.kind === "current").reduce((sum, part) => sum + part.items, 0) !==
      manifest.currentRowCount ||
    parts.filter(part => part.kind === "profiles").reduce((sum, part) => sum + part.items, 0) !==
      profiles.length ||
    canonicalJson(manifest) !== text
  )
    return invalid();
  return manifest;
}
const root = (header: Pick<ReplicaRollupHeader, "source" | "epoch" | "protocolEpoch">) =>
  `${libraryObjectRoot(header.source, header.epoch)}data/epoch-${header.protocolEpoch}/rollups/`;
export const replicaRollupObjectRoot = root;
async function put(provider: ReplicaObjectProvider, name: string, bytes: Uint8Array) {
  let saved = await provider.get(name);
  if (!saved) {
    await provider.putImmutable(name, bytes);
    saved = await provider.get(name);
  }
  if (!saved || saved.byteLength !== bytes.byteLength || bytesHash(saved) !== bytesHash(bytes))
    return invalid();
}

function fieldPayload(item: Uint8Array, kind: ReplicaRollupSection) {
  if (kind === "frames" && item.byteLength > 16 * 1024 * 1024) return invalid();
  if (kind === "current" || kind === "frames") return item;
  if (kind === "origins") {
    const origin = readObject(JSON.parse(decodeUtf8(item)));
    return origin.baseline === null ? undefined : encodeUtf8(canonicalJson(origin.baseline));
  }
  if (kind === "metadata") {
    const [name, payload] = decodeStoredKey(item);
    if (name?.kind !== "text" || payload?.kind !== "blob") return invalid();
    const index =
      name.value === "replica_events" ? 4 : name.value === "replica_inbox" ? 1 : undefined;
    if (index !== undefined) {
      const raw = decodeStoredKey(Buffer.from(payload.value, "hex"))[index];
      if (raw?.kind !== "blob") return invalid();
      return Buffer.from(raw.value, "hex");
    }
  }
  return undefined;
}
export async function hasLegacyReplicaFieldFrame(
  provider: Pick<ReplicaObjectProvider, "get"> & Partial<Pick<ReplicaObjectProvider, "list">>,
  scope: { source: string; epoch: string; original: ReplicaCheckpoint },
  frame: Uint8Array
) {
  const hash = bytesHash(frame),
    base = libraryObjectRoot(scope.source, scope.epoch);
  const saved = await provider.get(`${base}data/epoch-2/events/${hash}.bin`);
  if (saved) {
    if (bytesHash(saved) !== hash) return invalid();
    return true;
  }
  if (!provider.list) return false;
  // 已裁剪的旧帧以内容寻址的 v2 清单及其原包页证明所属轨道。
  const { listReplicaRollupManifests } = await import("./rollup-join");
  const prior = { source: scope.source, epoch: scope.epoch, protocolEpoch: 2 };
  for (const name of await listReplicaRollupManifests(provider, prior)) {
    const old = await readReplicaRollup(provider, {
      ...prior,
      id: name.slice(name.lastIndexOf("/") + 1, -5),
    });
    if (canonicalJson(old.manifest.original) !== canonicalJson(scope.original)) return invalid();
    for await (const page of old.pages("frames"))
      for (const raw of page) if (bytesHash(raw) === hash) return true;
  }
  return false;
}
async function frameTrack(
  provider: Pick<ReplicaObjectProvider, "get">,
  scope: ReplicaRollupHeader,
  frame: Uint8Array
) {
  if (
    scope.protocolEpoch !== 3 ||
    frame.length <= replicaFieldChunkBytes ||
    deflateReplicaFields(frame, () => undefined) === frame
  )
    return scope.protocolEpoch;
  if (!(await hasLegacyReplicaFieldFrame(provider, scope, frame)))
    throw new Error("REPLICA_LEGACY_FRAME_UNCONFIRMED");
  return 2;
}

/** 状态页与原始输入分别封口；来源变化时不发布可见清单，重复发布复用原字节。 */
export async function publishReplicaRollup(
  provider: ReplicaObjectProvider,
  source: ReplicaRollupSource,
  beforeSeal?: (rollup: VerifiedReplicaRollup) => Promise<void>
): Promise<VerifiedReplicaRollup> {
  try {
    source.check();
    if (source.header.protocolEpoch < 2) throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
    const declared = new Set<string>();
    const prefix = root(source.header),
      parts: ReplicaRollupPart[] = [];
    for (const kind of kinds)
      for await (const page of source.pages(kind)) {
        source.check();
        if (!Array.isArray(page) || !page.length || page.length > 1000) return invalid();
        if (source.header.protocolEpoch === 3) {
          const libraryRoot = libraryObjectRoot(source.header.source, source.header.epoch);
          for (const item of page) {
            if (kind === "frames") await frameTrack(provider, source.header, item);
            const payload = fieldPayload(item, kind);
            for (const hash of payload
              ? await replicaTransferFieldRoots(payload, hash =>
                  source.fieldObjects?.readFieldObject("roots", hash)
                )
              : []) {
              declared.add(hash);
              if (!source.fieldObjects) throw new Error("REPLICA_FIELD_SCOPE_INVALID");
              await publishReplicaFieldClosure(provider, libraryRoot, source.fieldObjects, hash);
            }
          }
        }
        const encoded = encoding.createEncoder();
        encoding.writeVarUint(encoded, page.length);
        for (const item of page) {
          if (!isReplicaBytes(item) || !item.byteLength) return invalid();
          encoding.writeVarUint8Array(encoded, item);
        }
        const raw = encoding.toUint8Array(encoded);
        if (raw.byteLength > PAGE_BYTES) throw new Error("REPLICA_ROLLUP_CAPACITY");
        const bytes = encodeStoredPayload(raw, raw.byteLength);
        if (bytes.byteLength > WIRE_PAGE_BYTES) throw new Error("REPLICA_ROLLUP_CAPACITY");
        const hash = bytesHash(bytes);
        await put(provider, `${prefix}parts/${hash}.bin`, bytes);
        parts.push({
          kind,
          hash,
          items: page.length,
          rawBytes: raw.byteLength,
          bytes: bytes.byteLength,
        });
        if (parts.length * 170 > MANIFEST_BYTES) throw new Error("REPLICA_ROLLUP_CAPACITY");
      }
    source.check();
    const bytes = encodeUtf8(
        canonicalJson({
          ...source.header,
          parts,
          ...(declared.size ? { fieldRoots: [...declared].sort() } : {}),
        })
      ),
      id = bytesHash(bytes);
    const manifest = decodeReplicaRollupManifest(bytes, {
      id,
      source: source.header.source,
      epoch: source.header.epoch,
      protocolEpoch: source.header.protocolEpoch,
    });
    await beforeSeal?.(verified(provider, id, manifest));
    source.check();
    await put(provider, `${prefix}manifests/${id}.json`, bytes);
    return verified(provider, id, manifest);
  } finally {
    await source.close?.();
  }
}
export async function readReplicaRollup(
  provider: Pick<ReplicaObjectProvider, "get">,
  expected: { id: string; source: string; epoch: string; protocolEpoch: number }
): Promise<VerifiedReplicaRollup> {
  digest(expected.id);
  const bytes = await provider.get(`${root(expected)}manifests/${expected.id}.json`);
  if (!bytes) return invalid();
  return verified(
    provider,
    expected.id,
    decodeReplicaRollupManifest(bytes, {
      id: expected.id,
      source: expected.source,
      epoch: expected.epoch,
      protocolEpoch: expected.protocolEpoch,
    })
  );
}
function verified(
  provider: Pick<ReplicaObjectProvider, "get">,
  id: string,
  manifest: ReplicaRollupManifest
): VerifiedReplicaRollup {
  const parts: VerifiedReplicaRollup["parts"] = async function* (kind) {
    if (!kinds.includes(kind)) return invalid();
    for (const part of manifest.parts.filter(part => part.kind === kind)) {
      const bytes = await provider.get(`${root(manifest)}parts/${part.hash}.bin`);
      if (!bytes || bytes.byteLength !== part.bytes || bytesHash(bytes) !== part.hash)
        return invalid();
      yield { part, bytes };
    }
  };
  const libraryRoot = libraryObjectRoot(manifest.source, manifest.epoch);
  return {
    id,
    manifest,
    ...(manifest.protocolEpoch === 3
      ? {
          async fields(item: Uint8Array, kind: ReplicaRollupSection, local?: ReplicaFieldObjects) {
            if (kind === "frames") await frameTrack(provider, manifest, item);
            const payload = fieldPayload(item, kind);
            for (const hash of payload
              ? await replicaTransferFieldRoots(
                  payload,
                  async hash =>
                    (await local?.readFieldObject("roots", hash)) ??
                    provider.get(replicaFieldObjectName(libraryRoot, "roots", hash))
                )
              : []) {
              if (!manifest.fieldRoots?.includes(hash)) return invalid();
              if (local) await receiveReplicaFieldClosure(provider, libraryRoot, local, hash);
              else await verifyReplicaFieldClosure(provider, libraryRoot, hash);
            }
          },
          frameProtocolEpoch: (frame: Uint8Array) => frameTrack(provider, manifest, frame),
        }
      : {}),
    parts,
    pages: async function* (kind) {
      for await (const item of parts(kind)) yield readReplicaRollupPage(item.bytes, item.part);
    },
  };
}
export function readReplicaRollupPage(bytes: Uint8Array, part: ReplicaRollupPart): Uint8Array[] {
  try {
    if (bytes.byteLength !== part.bytes || bytesHash(bytes) !== part.hash) return invalid();
    const raw = decodeStoredPayload(bytes, () => undefined, part.rawBytes);
    if (!raw || raw.bytes.byteLength !== part.rawBytes || raw.logicalByteLength !== part.rawBytes)
      return invalid();
    const reader = new StoredValueReader(raw.bytes),
      size = reader.count();
    if (size !== part.items) return invalid();
    const page: Uint8Array[] = [];
    for (let index = 0; index < size; index++) {
      const item = reader.data();
      if (!item.byteLength) return invalid();
      page.push(item);
    }
    reader.end();
    return page;
  } catch {
    return invalid();
  }
}
