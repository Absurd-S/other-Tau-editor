import {
  base64ToBytes,
  HistoryBaselineRequired,
  historyResourceChain,
  historyResourcePayloadHash,
  historyResourceValue,
  replayHistoryResourceChain,
  type HistoryResourceVersion,
  type DocumentHistoryEntry,
} from "@tau/collaboration";
import { canonicalJson, type HistoryResourceSet } from "@tau/db-schema/replication";

export interface HistoryResourceCandidate {
  resourceTarget?: string;
  phase: "prepared" | "pending" | "migration-required";
  ready: boolean;
  chain: (Omit<HistoryResourceVersion, "state"> & { state: string | null })[];
}
export interface HistoryResourceCommit {
  versionId: string;
  chain: { id: string; payloadHash: string }[];
  value: HistoryResourceSet;
}
export interface HistoryResourceScope {
  includeBaseline?: boolean;
  expectedDatabaseName: string;
  expectedGeneration: string;
  contentId: number;
  expectedCreatedAt: number;
  expectedSourceId: string;
  expectedDocumentId: string;
}
export type ScopedHistoryResourceCommit = HistoryResourceCommit & { scope: HistoryResourceScope };
export interface LocalHistoryResourceVersion {
  entry: DocumentHistoryEntry;
  updates: string[];
  previousSequence: number | null;
  versionKey: string;
  undone: boolean;
  resourceCandidate: HistoryResourceCandidate;
  resourceScope: HistoryResourceScope;
  resourceInventory: HistoryResourceSet | null;
}

export async function calculateHistoryResourceCandidate(
  candidate: HistoryResourceCandidate,
  check: () => void
): Promise<HistoryResourceCommit> {
  check();
  const chain = candidate.chain.map(version => ({
    ...version,
    state: version.state === null ? null : base64ToBytes(version.state),
  }));
  const target = chain.at(-1);
  if (!target) throw new Error("CONTENT_HISTORY_CONFLICT: 资源候选缺少原历史");
  if (!(target.retired === 1 && target.state === null)) {
    const versions = new Map(chain.map(version => [version.id, version]));
    let expected: HistoryResourceVersion[];
    try {
      expected = historyResourceChain(target, id => versions.get(id));
    } catch (error) {
      if (error instanceof HistoryBaselineRequired) throw error;
      throw new Error(
        "HISTORY_REPLAY_INVALID: " + (error instanceof Error ? error.message : "历史链校验失败"),
        { cause: error }
      );
    }
    if (
      versions.size !== chain.length ||
      canonicalJson(expected.map(v => v.id)) !== canonicalJson(chain.map(v => v.id))
    )
      throw new Error("CONTENT_HISTORY_CONFLICT: 资源候选包含不匹配的原历史链");
  } else if (chain.length !== 1) throw new Error("CONTENT_HISTORY_CONFLICT: 已退役历史候选不完整");
  const digest = async (bytes: Uint8Array) => {
    const value = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)));
    check();
    return Array.from(value, byte => byte.toString(16).padStart(2, "0")).join("");
  };
  let computed;
  try {
    computed = historyResourceValue(
      target,
      () => replayHistoryResourceChain(target, chain),
      digest
    );
  } catch (error) {
    // 回放和资源契约校验只依赖原件；异步摘要失败仍交给调度器退避。
    if (error instanceof Error && "historyIndex" in error) throw error;
    throw new Error("HISTORY_REPLAY_INVALID: 历史资源校验失败", { cause: error });
  }
  const [payloadHash, stateHash, unresolved, proof] = await Promise.all([
    computed.payloadHash,
    computed.stateHash,
    Promise.all(computed.unresolved),
    Promise.all(
      chain.map(async version => ({
        id: version.id,
        payloadHash: await historyResourcePayloadHash(version, digest),
      }))
    ),
  ]);
  check();
  return {
    versionId: target.id,
    chain: proof,
    value: { payloadHash, stateHash, resources: computed.resources, unresolved: unresolved.sort() },
  };
}

export interface HistoryFailureDetail {
  mismatch?: string;
  keyKind?: string;
  index?: number;
  length?: number;
  checkpoint?: boolean;
}

export interface HistoryResourceMetrics {
  failure?: HistoryFailureDetail;
  resourceTarget?: string;
  stage?: "read" | "baseline" | "replay" | "commit";
  versions: number;
  bytes: number;
  readMs: number;
  replayMs: number;
  commitMs: number;
}

export type HistoryCalculator = typeof calculateHistoryResourceCandidate;

/** 有界处理持久缺口；丢确认可重读，旧原件和旧路径不被改写。 */
export async function prepareHistoryResources(
  access: {
    read(includeBaseline?: boolean): Promise<HistoryResourceCandidate>;
    commit(value: HistoryResourceCommit, includeBaseline?: boolean): Promise<void>;
    check(): void;
    calculate?: HistoryCalculator;
    metrics?: HistoryResourceMetrics;
  },
  limit = 4
): Promise<boolean> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16)
    throw new Error("历史资源准备批次超过预算");
  const metrics = access.metrics;
  const measure = async <T>(
    stage: NonNullable<HistoryResourceMetrics["stage"]>,
    run: () => Promise<T>
  ) => {
    if (metrics) metrics.stage = stage;
    const start = performance.now();
    try {
      const result = await run();
      access.check();
      return result;
    } finally {
      if (metrics) {
        const field = stage === "commit" ? "commitMs" : stage === "replay" ? "replayMs" : "readMs";
        metrics[field] += Math.round(performance.now() - start);
      }
    }
  };
  const calculate = (candidate: HistoryResourceCandidate) => {
    if (metrics) {
      metrics.versions += candidate.chain.length;
      for (const { state } of candidate.chain) {
        if (state)
          metrics.bytes +=
            (state.length / 4) * 3 - (state.endsWith("==") ? 2 : state.endsWith("=") ? 1 : 0);
      }
    }
    return measure("replay", async () => {
      try {
        return await (access.calculate ?? calculateHistoryResourceCandidate)(
          candidate,
          access.check
        );
      } catch (error) {
        if (metrics && error instanceof Error && "historyDetail" in error)
          metrics.failure = error.historyDetail as HistoryFailureDetail;
        throw error;
      }
    });
  };
  for (let index = 0; index <= limit; index++) {
    access.check();
    if (metrics) metrics.resourceTarget = undefined;
    const candidate = await measure("read", () => access.read());
    if (metrics) metrics.resourceTarget = candidate.resourceTarget;
    if (candidate.ready) return true;
    if (!candidate.chain.length || index === limit) return false;
    let value: HistoryResourceCommit;
    let includeBaseline = false;
    try {
      value = await calculate(candidate);
    } catch (error) {
      if (!(error instanceof HistoryBaselineRequired)) throw error;
      access.check();
      includeBaseline = true;
      const extended = await measure("baseline", () => access.read(true));
      if (
        extended.chain.at(-1)?.id !== candidate.chain.at(-1)?.id ||
        extended.resourceTarget !== candidate.resourceTarget
      )
        throw new Error("CONTENT_HISTORY_CONFLICT: 追溯基线时目标版本已变化");
      try {
        value = await calculate(extended);
      } catch (error) {
        if (error instanceof HistoryBaselineRequired)
          throw new Error("HISTORY_DEPENDENCY_MISSING: 追溯后仍缺少原始基线", { cause: error });
        throw error;
      }
    }
    access.check();
    await measure("commit", () => access.commit(value, includeBaseline));
  }
  return false;
}
