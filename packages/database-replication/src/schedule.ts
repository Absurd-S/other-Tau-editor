export type ReplicaResourceDownloadMode = "on-demand" | "idle-prefetch";

export interface ReplicaSyncConfiguration {
  readonly autoSyncEnabled: boolean;
  readonly pollIntervalMs: 60_000 | 300_000 | 600_000;
  readonly syncOnForeground: boolean;
  readonly resourceDownloadMode: ReplicaResourceDownloadMode;
}
export const defaultReplicaSyncConfiguration: ReplicaSyncConfiguration = Object.freeze({
  autoSyncEnabled: true,
  pollIntervalMs: 300_000,
  syncOnForeground: true,
  resourceDownloadMode: "on-demand",
});
export interface ReplicaSyncConfigurationPort {
  read(): Promise<ReplicaSyncConfiguration>;
  write(value: ReplicaSyncConfiguration): Promise<ReplicaSyncConfiguration>;
}
export function readReplicaSyncConfiguration(
  value: unknown = defaultReplicaSyncConfiguration
): ReplicaSyncConfiguration {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("REPLICA_SCHEDULE_INVALID");
  const config = value as Record<string, unknown>;
  if (
    Object.keys(config).length !== 4 ||
    Object.keys(config).some(
      key =>
        !["autoSyncEnabled", "pollIntervalMs", "syncOnForeground", "resourceDownloadMode"].includes(
          key
        )
    ) ||
    typeof config.autoSyncEnabled !== "boolean" ||
    typeof config.syncOnForeground !== "boolean" ||
    (config.resourceDownloadMode !== "on-demand" &&
      config.resourceDownloadMode !== "idle-prefetch") ||
    ![60_000, 300_000, 600_000].includes(Number(config.pollIntervalMs)) ||
    typeof config.pollIntervalMs !== "number"
  )
    throw new Error("REPLICA_SCHEDULE_INVALID");
  return Object.freeze({
    autoSyncEnabled: config.autoSyncEnabled,
    pollIntervalMs: config.pollIntervalMs as ReplicaSyncConfiguration["pollIntervalMs"],
    syncOnForeground: config.syncOnForeground,
    resourceDownloadMode: config.resourceDownloadMode,
  });
}

export function replicaSyncRetryMilliseconds(failures: number, pollMilliseconds: number): number {
  const delays = [2_000, 5_000, 15_000, 30_000, 60_000];
  const delay = delays[Math.min(failures, delays.length - 1)];
  if (delay === undefined) throw new Error("REPLICA_SCHEDULE_INVALID");
  return Math.min(delay, pollMilliseconds, 300_000);
}
