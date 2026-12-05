/** 插件原子提交（context.transaction）的 IPC 契约：实体与关联来源为数字 ID，其余同 SDK。 */
import type { PluginEntityRef, PluginRecordData } from "@tau/plugins";
import type { PluginIndexes } from "@tau/plugins/query";
import type { PluginEntityCreate, PluginEntityPatch } from "./plugin-entities";
import type { PluginStorageDeclaration } from "@tau/db-schema/plugin-storage";

export type PluginTransactionCommitOp =
  | { op: "entity.create"; id: number; input: PluginEntityCreate }
  | {
      op: "entity.update";
      id: number;
      patch: PluginEntityPatch;
      expectedRevision?: string;
      indexes: Record<string, PluginIndexes>;
      storage?: Record<string, PluginStorageDeclaration>;
    }
  | {
      op: "entity.delete";
      id: number;
      expectedRevision?: string;
      storage?: Record<string, PluginStorageDeclaration>;
    }
  | {
      op: "record.insert";
      collection: string;
      id: string;
      data: PluginRecordData;
      storage?: PluginStorageDeclaration;
      indexes: PluginIndexes;
    }
  | {
      op: "record.update";
      collection: string;
      id: string;
      data: PluginRecordData;
      storage?: PluginStorageDeclaration;
      expectedRevision?: string;
      indexes: PluginIndexes;
    }
  | {
      op: "record.delete";
      collection: string;
      id: string;
      expectedRevision?: string;
      storage?: PluginStorageDeclaration;
    }
  | {
      op: "link.add";
      id: string;
      from: number;
      to: PluginEntityRef;
      role: string;
      data: Record<string, unknown>;
      readable: boolean;
      storage?: Record<string, PluginStorageDeclaration>;
    }
  | { op: "link.remove"; id: string; storage?: Record<string, PluginStorageDeclaration> }
  | {
      op: "link.reorder";
      from: number;
      ids: string[];
      storage?: Record<string, PluginStorageDeclaration>;
    };
