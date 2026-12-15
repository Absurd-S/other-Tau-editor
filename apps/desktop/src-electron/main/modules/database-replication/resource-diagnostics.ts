import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ReplicaDiagnosticContext,
  ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import { activationFailure } from "./activation-failure";
import { processMemory } from "../../services/replica-memory";
import { enterReplicaStage } from "../../services/perf-stall";

type Stage = "resource-sync" | "session-capture" | "session-receive";
export interface ResourceWork {
  scopeHash?: string;
  fileBytes?: number;
  step?:
    | "files"
    | "capture"
    | "receive"
    | "install"
    | "page"
    | "commit"
    | "verify"
    | "bytes"
    | "resource"
    | "toolImage"
    | "read"
    | "parse"
    | "compare"
    | "project";
  existing?: number;
  added?: number;
  batches?: number;
  pending?: number;
  failed?: number;
  deferred?: number;
}
const round = new AsyncLocalStorage<ReplicaDiagnosticContext>();
const reports: ReturnType<typeof finish>[] = [];
const retries: ReplicaDiagnosticEvent[] = [];
export function resourceReport() {
  return { stages: reports.slice(), retries: retries.slice() };
}
export function recordRetry(event: ReplicaDiagnosticEvent) {
  if (event.step !== "retry-scheduled") return;
  retries.push(event);
  if (retries.length > 16) retries.shift();
}

function finish(
  stage: Stage,
  t: number,
  before: ReturnType<typeof processMemory>,
  work: ResourceWork,
  error?: unknown
) {
  return {
    ...round.getStore(),
    stage,
    t,
    durationMs: Date.now() - t,
    ...work,
    before,
    after: processMemory(),
    failure: error === undefined ? undefined : activationFailure(error),
    locations:
      error instanceof Error
        ? error.stack
            ?.slice(0, 4096)
            .split("\n")
            .slice(1)
            .flatMap(line => {
              const location = line
                .replaceAll("\\", "/")
                .match(
                  /^\s*at .+\/dist-electron\/main\/([\w.-]{1,100}\.[cm]?js:\d{1,8}:\d{1,8})\)?$/
                );
              return location ? [location[1]] : [];
            })
            .slice(0, 5)
        : undefined,
  };
}

export async function observeResourceWork<T>(
  stage: Stage,
  work: ResourceWork,
  body: () => Promise<T>,
  context?: ReplicaDiagnosticContext
): Promise<T> {
  if (context) return round.run(context, () => observeResourceWork(stage, work, body));
  const leave = enterReplicaStage(stage);
  const t = Date.now(),
    before = processMemory();
  let failure: unknown;
  try {
    return await body();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    leave();
    try {
      const report = finish(stage, t, before, work, failure);
      if (
        report.failure ||
        report.durationMs >= 500 ||
        report.failed ||
        report.deferred ||
        (work.fileBytes ?? 0) >= 4 * 1024 * 1024 ||
        Math.abs(report.after.rss - before.rss) >= 32 * 1024 * 1024
      ) {
        reports.push(report);
        if (reports.length > 32) reports.shift();
        console.info("[replica:work]", JSON.stringify(report));
      }
    } catch {
      /* 采样异常不能覆盖业务错误。 */
    }
  }
}
