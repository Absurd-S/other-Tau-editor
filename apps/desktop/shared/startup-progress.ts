/** 主进程向渲染端推送的启动进度载荷（IPC 频道 startup:progress）。 */
export type StartupProgressEvent =
  | {
      kind: "content-plugins";
      phase: "scan" | "assemble";
      current: number;
      total: number;
      name?: string;
    }
  | {
      kind: "database";
      databaseName: string;
      phase: "opening" | "upgrading";
    };

export const STARTUP_PROGRESS_CHANNEL = "startup:progress";
export const SHELL_PAINT_READY_CHANNEL = "startup:shell-paint-ready";
