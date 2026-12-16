import type { JsonValue } from "./json";
export type { JsonValue } from "./json";
import { assertLocalId } from "./ids";
import type { Disposable } from "./contract";

export interface PluginSync {
  register(definition: SyncProviderDefinition): Disposable;
}

export interface RemoteFileInfo {
  name: string;
  path: string;
  size: number;
  lastModified?: number;
  hash?: string;
}

export type SyncWatchState = "connected" | "reconnecting" | "disconnected";
export interface SyncWatchCallbacks {
  readonly signal: AbortSignal;
  onChange(): void;
  onState(state: SyncWatchState): void;
}
export interface SyncWatchHandle {
  close(): void | Promise<void>;
}
export interface SyncChangeBatch {
  readonly changes: readonly { readonly path: string; readonly type: "put" | "delete" }[];
  readonly cursor: string;
  readonly resetRequired?: boolean;
  readonly hasMore?: boolean;
}

/** 与现有同步消费者保持相同的字节接口和返回语义。 */
export interface SyncProvider {
  uploadFile(objectName: string, content: Uint8Array): Promise<boolean>;
  downloadFile(objectName: string): Promise<Uint8Array>;
  /** 对实际对象字节计算本轮挑战摘要，旧服务不支持时返回 null。 */
  proveObject?(objectName: string, nonce: string): Promise<string | null>;
  /** 按请求顺序返回独立摘要。单项 null 需要下载原件，整批 null 回退到单项挑战。 */
  proveObjects?(
    challenges: readonly { name: string; nonce: string }[]
  ): Promise<readonly (string | null)[] | null>;
  fileExists(objectName: string): Promise<boolean>;
  listFiles(prefix?: string): Promise<RemoteFileInfo[]>;
  createFileIfAbsent(objectName: string, content: Uint8Array): Promise<boolean>;
  /** 一批至多 256 个明确路径。缺失视作成功，权限不足抛出 REPLICA_DELETE_FORBIDDEN。 */
  deleteObjects?(names: readonly string[]): Promise<{ deleted: readonly string[] }>;
  /** 无游标时返回当前索引位置；宿主先取得该位置，再列举基线以关闭发现空窗。 */
  listChanges?(cursor?: string): Promise<SyncChangeBatch>;
  /** connected 表示当前命名空间订阅已确认，推送仅负责唤醒。 */
  watch?(callbacks: SyncWatchCallbacks): SyncWatchHandle | Promise<SyncWatchHandle>;
}

export interface SyncProviderDefinition {
  id: string;
  name: string;
  create(config: JsonValue): SyncProvider;
}

export function defineSyncProvider(
  definition: SyncProviderDefinition
): Readonly<SyncProviderDefinition> {
  assertLocalId(definition.id);
  if (!definition.name.trim() || typeof definition.create !== "function")
    throw new Error("同步提供方声明无效");
  return Object.freeze(definition);
}
