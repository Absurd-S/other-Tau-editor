import type { SyncRendererRequest } from "@tau/plugins/provider-host";
export type { SyncRendererRequest } from "@tau/plugins/provider-host";
export type { SyncRendererEvent } from "@tau/plugins/provider-host";
export type SyncRendererMessage = SyncRendererRequest & { requestId: string };
export interface SyncRendererReply {
  requestId: string;
  result?: unknown;
  error?: string;
  errorName?: string;
}

/** 冒号不属于合法库名，临时同步桥不能被普通开库流程认领。 */
export const PAIRING_WORKSPACE_PREFIX = "pairing:";
