import { prepareReplicaWrite } from "../database-replication/managed";
import type { CommandContext } from "@tau/rpc";
import type Database from "better-sqlite3";
import { basename } from "node:path";
import {
  preparePluginStorageValue,
  type PluginStorageDeclaration,
  type PluginStorageScope,
  type PluginStorageUpdate,
} from "@tau/db-schema/plugin-storage";
import {
  readPluginStorageValues,
  commitPluginStorageValues,
  assertPluginStorageDeclaration,
  readPluginStorageReadiness,
} from "@tau/database-replication/main/plugin-storage-values";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { asynchronousDatabaseCommand } from "../database-command";
import { prepareReplicaFileForDatabase } from "../content-runtime/file-source-input";

interface Scope {
  databaseName: string;
  pluginId: string;
  scope: PluginStorageScope;
}
export function pluginStorageSource(db: Database.Database): string {
  return ContentIdentityTable.establishBaseline(db).sourceId;
}
export async function preparePluginStoragePayload<T>(
  db: Database.Database,
  value: T,
  declaration: PluginStorageDeclaration | undefined,
  check: () => void = () => undefined
): Promise<T> {
  assertPluginStorageDeclaration(db, declaration);
  return preparePluginStorageValue(value, declaration, reference =>
    prepareReplicaFileForDatabase(db, reference, check)
  );
}

export default class PluginStorageTable {
  static getListenEvents() {
    return {
      "plugin-storage:pending": this.pending.bind(this),
      "plugin-storage:readiness": (db: Database.Database) => readPluginStorageReadiness(db),
      "plugin-storage:commit": asynchronousDatabaseCommand(this.commit.bind(this)),
    };
  }
  private static check(db: Database.Database, input: Scope) {
    if (
      !db.open ||
      basename(db.name).replace(/\.db$/, "") !== input.databaseName.replace(/\.db$/, "") ||
      !input.pluginId
    )
      throw new Error("插件存储资料库或归属已变化");
  }
  static pending(db: Database.Database, input: Scope & { version: number }) {
    this.check(db, input);
    return readPluginStorageValues(
      db,
      pluginStorageSource(db),
      input.pluginId,
      input.scope,
      input.version
    );
  }
  static async commit(
    db: Database.Database,
    input: Scope & {
      declaration: PluginStorageDeclaration;
      updates: readonly PluginStorageUpdate[];
      progressId?: string;
    },
    context?: CommandContext
  ) {
    this.check(db, input);
    const updates: PluginStorageUpdate[] = [];
    let reportedAt = Date.now();
    const report = (interval: number) => {
      if (!input.progressId || !context || Date.now() - reportedAt < interval) return;
      reportedAt = Date.now();
      try {
        context.broadcastAll("plugin-storage:prepared", input.progressId, updates.length);
      } catch {
        console.warn("插件存储迁移进度通知失败");
      }
    };
    for (const update of input.updates) {
      updates.push({
        original: update.original,
        migrated: {
          ...update.migrated,
          value: await preparePluginStoragePayload(
            db,
            update.migrated.value,
            input.declaration,
            () => {
              this.check(db, input);
              // 单个大文件可能跨越多次分片读写，期间不增加已准备的记录数。
              report(10_000);
            }
          ),
        },
      });
      report(updates.length === input.updates.length ? 0 : 200);
    }
    const preparingWrite = prepareReplicaWrite(db);
    if (preparingWrite) await preparingWrite;
    this.check(db, input);
    return commitPluginStorageValues(
      db,
      pluginStorageSource(db),
      input.pluginId,
      input.scope,
      input.declaration,
      updates
    );
  }
}
