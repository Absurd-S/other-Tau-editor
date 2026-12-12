export interface ReplicaSyncProgress {
  readonly stage:
    | "preparing"
    | "backing-up"
    | "preparing-content"
    | "scanning"
    | "building"
    | "uploading-checkpoint"
    | "uploading-changes"
    | "checking-remote"
    | "downloading-changes"
    | "applying"
    | "syncing-resources"
    | "reading-manifest"
    | "downloading"
    | "installing"
    | "registering";
  readonly completed?: number;
  readonly total?: number;
  readonly bytesCompleted?: number;
  readonly bytesTotal?: number;
  readonly rowsCompleted?: number;
  readonly rowsTotal?: number;
}
export type ReplicaProgressListener = (progress: ReplicaSyncProgress) => void;

export function throttleReplicaProgress(send: ReplicaProgressListener): ReplicaProgressListener {
  let last: ReplicaSyncProgress | undefined;
  let at = 0;
  return progress => {
    const now = Date.now();
    if (
      last?.stage === progress.stage &&
      now - at < 200 &&
      !(progress.total && progress.completed === progress.total)
    )
      return;
    last = progress;
    at = now;
    send(progress);
  };
}

export function downloadProgress(
  parts: readonly { bytes: number }[],
  send?: ReplicaProgressListener
) {
  const bytesTotal = parts.reduce((sum, part) => sum + part.bytes, 0);
  const seen = new Set<object>();
  let bytesCompleted = 0;
  return (part?: { bytes: number }) => {
    if (part) {
      if (seen.has(part)) return;
      seen.add(part);
      bytesCompleted += part.bytes;
    }
    send?.({
      stage: "downloading",
      completed: seen.size,
      total: parts.length,
      bytesCompleted,
      bytesTotal,
    });
  };
}

export function describeReplicaProgress(p: ReplicaSyncProgress, stage: string) {
  const ratio = (value: number, total?: number) => (total ? value + " / " + total : String(value));
  const details = [stage];
  if (p.rowsTotal && !p.total) details.push(ratio(p.rowsCompleted ?? 0, p.rowsTotal));
  if (p.completed !== undefined && (p.completed || p.total))
    details.push(ratio(p.completed, p.total));
  if (p.bytesCompleted !== undefined) {
    const unit = (p.bytesTotal ?? p.bytesCompleted) >= 1048576 ? 1048576 : 1024;
    const size = (value: number) => Number((value / unit).toFixed(2));
    details.push(
      ratio(size(p.bytesCompleted), p.bytesTotal ? size(p.bytesTotal) : undefined) +
        (unit === 1024 ? " KiB" : " MiB")
    );
  }
  const fraction = p.bytesTotal
    ? (p.bytesCompleted ?? 0) / p.bytesTotal
    : p.total
      ? (p.completed ?? 0) / p.total
      : p.rowsTotal
        ? (p.rowsCompleted ?? 0) / p.rowsTotal
        : undefined;
  return { label: details.join(" · "), value: fraction === undefined ? undefined : 100 * fraction };
}
