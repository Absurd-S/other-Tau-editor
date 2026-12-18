import type { PerfEvent, PerfIncident } from "../../../shared/perf-diagnostics";

export const incidentKey = (incident: Pick<PerfIncident, "sessionId" | "id">) =>
  `${incident.sessionId}:${incident.id}`;

function maxUiBlockedMs(incident: Pick<PerfIncident, "events" | "startedAt">) {
  let maximum: number | undefined;
  for (const event of incident.events)
    if (
      ["event-loop", "longtask", "interaction", "frame"].includes(event.kind) &&
      event.receivedAt >= incident.startedAt &&
      event.ms !== undefined
    )
      maximum = Math.max(maximum ?? 0, event.ms);
  return maximum;
}

export function isRendererCrash(
  reason: string | undefined
): reason is "renderer-oom" | "renderer-crashed" {
  return reason === "renderer-oom" || reason === "renderer-crashed";
}

export function perfEventSeverity(event: Pick<PerfEvent, "kind" | "ms" | "label">) {
  if (event.kind === "exception" && isRendererCrash(event.label)) return 3;
  if (event.kind === "unresponsive" || event.kind === "exception") return 2;
  return ["event-loop", "longtask", "interaction", "frame"].includes(event.kind) &&
    (event.ms ?? 0) >= 5000
    ? 1
    : 0;
}

export function incidentSeverity(incident: Pick<PerfIncident, "events" | "reasons" | "startedAt">) {
  if (incident.reasons.some(row => isRendererCrash(row.reason))) return 3;
  if (
    incident.reasons.some(row =>
      ["window-unresponsive", "exception", "react-loop"].includes(row.reason)
    )
  )
    return 2;
  return (maxUiBlockedMs(incident) ?? 0) >= 5000 ? 1 : 0;
}

const hasEvidence = (row: PerfIncident) =>
  Boolean(
    (row.cpu?.status === "complete" && row.cpu.profile) ||
    (row.graphics?.status === "complete" && row.graphics.stages?.length) ||
    row.media?.sessions.some(session => session.captureReason)
  );

const comparePerfIncidents = (a: PerfIncident, b: PerfIncident) =>
  incidentSeverity(b) - incidentSeverity(a) ||
  Number(hasEvidence(b)) - Number(hasEvidence(a)) ||
  b.startedAt - a.startedAt;

export function incidentIndex(incident: PerfIncident) {
  const exit = incident.events.findLast(
    event =>
      event.receivedAt >= incident.startedAt &&
      event.kind === "exception" &&
      isRendererCrash(event.label)
  );
  return {
    id: incident.id,
    sessionId: incident.sessionId,
    startedAt: incident.startedAt,
    status: incident.status,
    reasons: incident.reasons,
    rendererExit: exit && { pid: exit.source.pid, reason: exit.label, t: exit.t, ...exit.values },
    maxUiBlockedMs: maxUiBlockedMs(incident),
    appVersion: incident.environment?.appVersion,
    cpuStatus: incident.cpu?.status,
    cpuReason: incident.cpu?.reason,
    hasCpuProfile: !!incident.cpu?.profile,
    sampledMs: incident.cpu?.summary?.sampledMs,
    profilerStartMs: incident.cpu?.profilerStartMs,
    profilerStopMs: incident.cpu?.profilerStopMs,
    firstSampleDelayMs: incident.cpu?.firstSampleDelayMs,
    errors: incident.summary.errors,
    events: incident.summary.events,
    graphicsStatus: incident.graphics?.status,
    graphicsReason: incident.graphics?.reason,
    media: incident.media?.sessions
      .filter(row => row.captureReason)
      .map(row => ({
        playbackId: row.playbackId,
        generation: row.generation,
        assessment: row.assessment,
        findings: row.findings,
      })),
  };
}

/** 同一现场以较后传入的内存版本为准，当前会话没有异常时优先带回重启前的最后一次。 */
export function selectPerfIncidents(
  incidents: readonly PerfIncident[],
  sessionId: string,
  maxBytes = 4 * 1024 * 1024
) {
  const recent = [...new Map(incidents.map(row => [incidentKey(row), row])).values()].sort(
    (a, b) => b.startedAt - a.startedAt
  );
  const ranked = [...recent].sort(comparePerfIncidents);
  const latest = recent.find(row => row.sessionId === sessionId) ?? recent[0];
  const current = ranked.find(row => row.sessionId === sessionId);
  const historical = ranked.find(row => row.sessionId !== sessionId);
  const crash = recent.find(row => row.reasons.some(reason => isRendererCrash(reason.reason)));
  const selected: PerfIncident[] = [];
  let bytes = 0;
  for (const row of new Set([crash, latest, current, historical, ...ranked])) {
    if (!row) continue;
    const size = Number.isFinite(maxBytes) ? Buffer.byteLength(JSON.stringify(row)) : 0;
    if (bytes + size > maxBytes) continue;
    selected.push(row);
    bytes += size;
    if (selected.length === 3) break;
  }
  return selected.sort((a, b) => b.startedAt - a.startedAt);
}

export function incidentReport(
  candidates: readonly PerfIncident[],
  sessionId: string,
  unreadable: number,
  maxBytes?: number
) {
  const unique = new Map(candidates.map(row => [incidentKey(row), row]));
  const incidents = selectPerfIncidents([...unique.values()], sessionId, maxBytes);
  const selected = new Set(incidents.map(incidentKey));
  const index = [...unique].map(([key, row]) => {
    const included = selected.has(key);
    return {
      ...incidentIndex(row),
      included,
      omissionReason: included ? undefined : "selection-budget",
    };
  });
  return { incidents, index, unreadable, omitted: unreadable + index.length - incidents.length };
}
