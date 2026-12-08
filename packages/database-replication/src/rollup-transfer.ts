import {
  canonicalJson,
  readObject,
  readText,
  readReplicaCheckpointIdentity,
  readReplicaAppliedVector,
  assertCounter,
  type ReplicaCheckpoint,
} from "@tau/db-schema/replication";
import { decodeUtf8, encodeUtf8 } from "./bytes";
import { bytesHash, libraryObjectRoot } from "./objects";
import { decodeStoredPayload, encodeStoredPayload } from "./stored-payload";
import type { ReplicaObjectProvider } from "./transport";
import * as encoding from "lib0/encoding";
import { StoredValueReader } from "./stored-values";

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
  readonly parts: readonly ReplicaRollupPart[];
}
export interface ReplicaRollupSource {
  readonly header: ReplicaRollupHeader;
  pages(kind: ReplicaRollupSection): AsyncIterable<readonly Uint8Array[]>;
  check(): void;
}
export interface VerifiedReplicaRollup {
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
  expected: { id: string; source: string; epoch: string; protocolEpoch: number }
): ReplicaRollupManifest {
  if (bytes.byteLength > MANIFEST_BYTES || bytesHash(bytes) !== expected.id) return invalid();
  const text = decodeUtf8(bytes),
    input = readObject(JSON.parse(text));
  if (
    input.format !== "tau-replica-rollup" ||
    input.version !== 1 ||
    input.source !== expected.source ||
    input.epoch !== expected.epoch ||
    input.protocolEpoch !== expected.protocolEpoch ||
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
  const manifest: ReplicaRollupManifest = {
    format: "tau-replica-rollup",
    version: 1,
    protocolEpoch: expected.protocolEpoch,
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

/** 状态页与原始输入分别封口；来源变化时不发布可见清单，重复发布复用原字节。 */
export async function publishReplicaRollup(
  provider: ReplicaObjectProvider,
  source: ReplicaRollupSource,
  beforeSeal?: (rollup: VerifiedReplicaRollup) => Promise<void>
): Promise<VerifiedReplicaRollup> {
  source.check();
  if (source.header.protocolEpoch < 2) throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  const prefix = root(source.header),
    parts: ReplicaRollupPart[] = [];
  for (const kind of kinds)
    for await (const page of source.pages(kind)) {
      source.check();
      if (!Array.isArray(page) || !page.length || page.length > 1000) return invalid();
      const encoded = encoding.createEncoder();
      encoding.writeVarUint(encoded, page.length);
      for (const item of page) {
        if (!(item instanceof Uint8Array) || !item.byteLength) return invalid();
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
  const bytes = encodeUtf8(canonicalJson({ ...source.header, parts })),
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
}
export async function readReplicaRollup(
  provider: Pick<ReplicaObjectProvider, "get">,
  expected: { id: string; source: string; epoch: string; protocolEpoch: number }
): Promise<VerifiedReplicaRollup> {
  digest(expected.id);
  const bytes = await provider.get(`${root(expected)}manifests/${expected.id}.json`);
  if (!bytes) return invalid();
  return verified(provider, expected.id, decodeReplicaRollupManifest(bytes, expected));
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
  return {
    id,
    manifest,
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
