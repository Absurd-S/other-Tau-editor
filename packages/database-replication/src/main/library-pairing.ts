import { ReplicaDiagnostics, replicaDiagnosticId } from "../diagnostics";
import { canonicalJson } from "@tau/db-schema/replication";
import { readReplicaPairing, type ReplicaRegistrationPort } from "../registration";
import { mainReplicaLibraryRequest } from "./registration";

export interface ReplicaLibraryPairingRequest {
  readonly id: string;
  readonly name: string;
  readonly providerId: string;
  readonly pairing: string;
  readonly parent?: string;
}
type Phase = "requested" | "installed" | "published" | "complete";
export interface ReplicaLibraryPairingOperation {
  readonly format: "tau-replica-library-pairing";
  readonly version: 1;
  readonly request: ReplicaLibraryPairingRequest;
  readonly phase: Phase;
  readonly retained?: true;
}
const phases: readonly Phase[] = ["requested", "installed", "published", "complete"];
const key = "replica-library-pairing";
const damaged = () => new Error("REPLICA_PAIRING_DAMAGED: 本机配对请求损坏，原材料保留");
const conflict = () => new Error("REPLICA_PAIRING_CONFLICT: 原配对请求已变化，请继续原请求");
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function request(value: unknown): ReplicaLibraryPairingRequest {
  if (
    !record(value) ||
    Object.keys(value).some(
      field => !["id", "name", "providerId", "pairing", "parent"].includes(field)
    ) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.providerId !== "string" ||
    typeof value.pairing !== "string" ||
    (value.parent !== undefined &&
      (typeof value.parent !== "string" ||
        !value.parent ||
        value.parent.includes("\0") ||
        value.parent.length > 4096))
  )
    throw damaged();
  const pairing = canonicalJson(readReplicaPairing(value.pairing));
  mainReplicaLibraryRequest(value.id, value.name, {
    initialization: "join",
    providerId: value.providerId,
    pairing,
  });
  return {
    id: value.id,
    name: value.name,
    providerId: value.providerId,
    pairing,
    ...(value.parent === undefined ? {} : { parent: value.parent as string }),
  };
}

function decode(raw: string): ReplicaLibraryPairingOperation {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw damaged();
  }
  if (
    !record(value) ||
    Object.keys(value).some(
      field => !["format", "version", "request", "phase", "retained"].includes(field)
    ) ||
    value.format !== "tau-replica-library-pairing" ||
    value.version !== 1 ||
    !phases.includes(value.phase as Phase) ||
    (value.retained !== undefined && (value.retained !== true || value.phase === "complete"))
  )
    throw damaged();
  return {
    format: value.format,
    version: 1,
    request: request(value.request),
    phase: value.phase as Phase,
    ...(value.retained === true ? { retained: true as const } : {}),
  };
}

/** 先耐久保存请求，再触及候选；已安装记录是重试不再初始化旧路径的边界。 */
function diagnosePairing(operation: ReplicaLibraryPairingOperation, error?: unknown): void {
  const pairing = readReplicaPairing(operation.request.pairing);
  new ReplicaDiagnostics({
    source: pairing.sourceId,
    epoch: pairing.epoch,
    actor: "unassigned",
  }).emit(
    "lifecycle",
    "pair",
    {
      eventHash: replicaDiagnosticId(operation.request.id),
      state: operation.retained ? "paused" : operation.phase,
    },
    error
  );
}
export class ReplicaLibraryPairings {
  constructor(private readonly port: ReplicaRegistrationPort) {}
  async read(): Promise<ReplicaLibraryPairingOperation | undefined> {
    const raw = await this.port.read(key);
    return raw === undefined ? undefined : decode(raw);
  }
  async begin(input: ReplicaLibraryPairingRequest): Promise<ReplicaLibraryPairingOperation> {
    try {
      const normalized = request(input);
      for (let attempt = 0; attempt < 3; attempt++) {
        const raw = await this.port.read(key);
        const current = raw === undefined ? undefined : decode(raw);
        if (
          current &&
          (current.request.id === normalized.id ||
            (current.phase !== "complete" && !current.retained))
        ) {
          if (canonicalJson(current.request) !== canonicalJson(normalized)) throw conflict();
          return current;
        }
        if (current && raw !== undefined) {
          const archiveKey = `${key}:${current.request.id}`;
          const original = await this.port.read(archiveKey);
          if (
            original !== undefined &&
            canonicalJson(decode(original).request) !== canonicalJson(current.request)
          )
            throw conflict();
          if (!(await this.port.compare(archiveKey, original, raw))) throw conflict();
        }
        const next: ReplicaLibraryPairingOperation = {
          format: "tau-replica-library-pairing",
          version: 1,
          request: normalized,
          phase: "requested",
        };
        if (await this.port.compare(key, raw, canonicalJson(next))) {
          diagnosePairing(next);
          return next;
        }
      }
      throw conflict();
    } catch (error) {
      try {
        diagnosePairing(
          {
            format: "tau-replica-library-pairing",
            version: 1,
            request: request(input),
            phase: "requested",
          },
          error
        );
      } catch {
        new ReplicaDiagnostics({
          source: "pairing",
          epoch: "unassigned",
          actor: "unassigned",
        }).emit("lifecycle", "pair", {}, error);
      }
      throw error;
    }
  }
  async advance(
    expected: ReplicaLibraryPairingOperation,
    phase: Phase
  ): Promise<ReplicaLibraryPairingOperation> {
    try {
      if (phases.indexOf(phase) !== phases.indexOf(expected.phase) + 1) throw conflict();
      const raw = await this.port.read(key);
      if (raw === undefined) throw conflict();
      const current = decode(raw);
      if (current.retained || expected.retained) throw conflict();
      if (canonicalJson(current.request) !== canonicalJson(expected.request)) throw conflict();
      if (phases.indexOf(current.phase) >= phases.indexOf(phase)) return current;
      if (current.phase !== expected.phase) throw conflict();
      const next = { ...current, phase };
      if (!(await this.port.compare(key, raw, canonicalJson(next)))) throw conflict();
      diagnosePairing(next);
      return next;
    } catch (error) {
      diagnosePairing(expected, error);
      throw error;
    }
  }

  async setRetained(id: string, retained: boolean): Promise<ReplicaLibraryPairingOperation> {
    const raw = await this.port.read(key);
    if (raw === undefined) throw conflict();
    const current = decode(raw);
    if (current.request.id !== id) throw conflict();
    if (current.phase === "complete" || Boolean(current.retained) === retained) return current;
    const next = {
      format: current.format,
      version: current.version,
      request: current.request,
      phase: current.phase,
      ...(retained ? { retained: true as const } : {}),
    };
    if (!(await this.port.compare(key, raw, canonicalJson(next)))) {
      const error = conflict();
      diagnosePairing(current, error);
      throw error;
    }
    diagnosePairing(next);
    return next;
  }
}

interface PairingPorts<T> {
  readonly pairings: ReplicaLibraryPairings;
  readonly id: string;
  readonly check: () => void;
  readonly install: (request: ReplicaLibraryPairingRequest) => Promise<void>;
  readonly publish: (request: ReplicaLibraryPairingRequest) => Promise<T>;
}

export async function publishReplicaLibraryPairing<T>(
  input: PairingPorts<T>
): Promise<{ operation: ReplicaLibraryPairingOperation; published?: T }> {
  let current = await input.pairings.read();
  if (!current || current.request.id !== input.id) throw conflict();
  if (current.retained) throw conflict();
  if (current.phase === "complete") return { operation: current };
  input.check();
  if (current.phase === "requested") {
    await input.install(current.request);
    input.check();
    current = await input.pairings.advance(current, "installed");
  }
  input.check();
  const published = await input.publish(current.request);
  input.check();
  const confirmed = await input.pairings.read();
  if (
    !confirmed ||
    canonicalJson(confirmed.request) !== canonicalJson(current.request) ||
    confirmed.retained
  )
    throw conflict();
  if (current.phase === "installed") current = await input.pairings.advance(current, "published");
  return { operation: current, published };
}

export async function completeReplicaLibraryPairing<T>(
  input: PairingPorts<T> & { readonly adopt: (published: T) => Promise<void> }
): Promise<ReplicaLibraryPairingOperation> {
  const result = await publishReplicaLibraryPairing(input);
  if (result.operation.phase === "complete") return result.operation;
  if (result.published === undefined) throw conflict();
  input.check();
  await input.adopt(result.published);
  return input.pairings.advance(result.operation, "complete");
}
