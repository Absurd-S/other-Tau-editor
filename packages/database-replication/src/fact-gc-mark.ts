import {
  canonicalJson,
  readObject,
  readText,
  readReplicaAppliedVector,
} from "@tau/db-schema/replication";
import { decodeUtf8, encodeUtf8 } from "./bytes";
import { bytesHash } from "./objects";
import { readReplicaResourceGcScope, type ReplicaResourceGcScope } from "./resource-gc";
import {
  readReplicaFieldOriginalRequest,
  type ReplicaFieldOriginalRequest,
} from "./field-original";

export interface ReplicaFactGcMark {
  readonly format: "tau-replica-fact-gc";
  readonly version: 1;
  readonly kind: "mark";
  readonly handler: string;
  readonly scope: ReplicaResourceGcScope;
  readonly nonce: string;
  readonly horizon: Readonly<Record<string, string>>;
  readonly participants: readonly { readonly actor: string; readonly roots: string }[];
  readonly entries: readonly {
    readonly id: string;
    readonly payload: string;
    readonly original: ReplicaFieldOriginalRequest;
    readonly guards?: Readonly<Record<string, string>>;
  }[];
}
const invalid = (): never => {
  throw new Error("REPLICA_FACT_GC_INVALID: 事实载荷标记无效，原件保留");
};
const hash = (value: unknown): string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : invalid();
const ordered = (values: readonly string[]) =>
  values.every((value, at) => at === 0 || values[at - 1]! < value);

export function readReplicaFactGcContent(
  value: unknown,
  expected: { source: string; epoch: string }
) {
  const input = readObject(value),
    scope = readReplicaResourceGcScope(input.scope);
  if (
    scope.source !== expected.source ||
    scope.epoch !== expected.epoch ||
    scope.protocolEpoch < 2 ||
    typeof input.nonce !== "string" ||
    !/^[a-zA-Z0-9_-]{16,128}$/.test(input.nonce) ||
    !Array.isArray(input.entries) ||
    !input.entries.length ||
    input.entries.length > 256
  )
    return invalid();
  const entries = input.entries.map(raw => {
    const value = readObject(raw),
      original = readReplicaFieldOriginalRequest(value.original);
    if (original.source !== scope.source || original.epoch !== scope.epoch) return invalid();
    const guards =
      value.guards === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(readObject(value.guards)).map(([field, digest]) => [
              readText(field),
              hash(digest),
            ])
          );
    const entry = {
      id: readText(value.id),
      payload: hash(value.payload),
      original,
      ...(guards === undefined ? {} : { guards }),
    };
    if (canonicalJson(entry) !== canonicalJson(value)) return invalid();
    return entry;
  });
  if (!ordered(entries.map(entry => entry.id))) return invalid();
  return {
    handler: readText(input.handler),
    scope,
    nonce: input.nonce,
    horizon: readReplicaAppliedVector(input.horizon),
    entries,
  };
}

export function decodeReplicaFactGcMark(
  bytes: Uint8Array,
  expected: { source: string; epoch: string; id: string }
) {
  try {
    if (!bytes.length || bytes.length > 1024 * 1024 || bytesHash(bytes) !== hash(expected.id))
      return invalid();
    const text = decodeUtf8(bytes),
      input = readObject(JSON.parse(text)),
      scope = readReplicaResourceGcScope(input.scope);
    if (
      input.format !== "tau-replica-fact-gc" ||
      input.version !== 1 ||
      input.kind !== "mark" ||
      scope.source !== expected.source ||
      scope.epoch !== expected.epoch ||
      scope.protocolEpoch < 2 ||
      typeof input.nonce !== "string" ||
      !/^[a-zA-Z0-9_-]{16,128}$/.test(input.nonce) ||
      !Array.isArray(input.participants) ||
      !input.participants.length ||
      input.participants.length > 256 ||
      !Array.isArray(input.entries) ||
      !input.entries.length ||
      input.entries.length > 256
    )
      return invalid();
    const participants = input.participants.map(raw => {
      const value = readObject(raw),
        member = { actor: readText(value.actor), roots: hash(value.roots) };
      if (canonicalJson(member) !== canonicalJson(value)) return invalid();
      return member;
    });
    if (!ordered(participants.map(member => member.actor))) return invalid();
    const mark: ReplicaFactGcMark = {
      format: "tau-replica-fact-gc",
      version: 1,
      kind: "mark",
      ...readReplicaFactGcContent(input, expected),
      participants,
    };
    if (canonicalJson(mark) !== text || bytesHash(encodeUtf8(text)) !== expected.id)
      return invalid();
    return { id: expected.id, mark };
  } catch {
    return invalid();
  }
}
export function encodeReplicaFactGcMark(mark: ReplicaFactGcMark): Uint8Array {
  const bytes = encodeUtf8(canonicalJson(mark));
  decodeReplicaFactGcMark(bytes, { ...mark.scope, id: bytesHash(bytes) });
  return bytes;
}
