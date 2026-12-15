import { app } from "electron";
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import type { TablePolicy } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import PathUtil from "../../utils/PathUtil";
import { LoopbackReplicaProvider } from "./local-relay";
import type { DesktopReplicaRegistration } from "./host";
import {
  noteValidationTables,
  noteValidationPolicies,
  resourceNoteValidationTables,
  validateNoteConnection,
} from "./content-validation";
import {
  whiteboardValidationTables,
  whiteboardValidationPolicies,
  validateWhiteboardConnection,
} from "./whiteboard-validation";

/** 受控验证资料库采用正式宿主路径，范围不能由普通渲染请求放开。 */
export function readReplicaValidation():
  | { database: string; registration: DesktopReplicaRegistration }
  | undefined {
  if (app.isPackaged || process.env.TAU_REPLICA_VALIDATION !== "1") return;
  const root = process.env.TAU_HOME_DIR;
  if (!root || !isAbsolute(root) || resolve(PathUtil.getAppDir()) !== resolve(root, ".editor"))
    throw new Error("复制验证必须使用独立的 Tau 目录");
  const input: unknown = JSON.parse(
    readFileSync(join(PathUtil.getAppDir(), "replica-validation.json"), "utf8")
  );
  if (!input || typeof input !== "object") throw new Error("复制验证配置无效");
  const data = input as Record<string, unknown>;
  if (
    typeof data.database !== "string" ||
    !/^[a-zA-Z0-9_-]+\.db$/.test(data.database) ||
    !Array.isArray(data.tables) ||
    !data.tables.length ||
    data.tables.some(name => typeof name !== "string") ||
    typeof data.source !== "string" ||
    typeof data.epoch !== "string" ||
    typeof data.actor !== "string" ||
    typeof data.url !== "string" ||
    typeof data.token !== "string" ||
    typeof data.join !== "boolean"
  )
    throw new Error("复制验证配置字段无效");
  const url = new URL(data.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password)
    throw new Error("复制验证提供方必须是本机服务");
  const tables = new Set(data.tables as string[]),
    endpoint = url.href.replace(/\/$/, ""),
    token = data.token;
  const basicTodos = data.profile === "basic-todos";
  const basicNotes = data.profile === "basic-notes";
  const resourceNotes = data.profile === "resource-notes";
  const basicBoards = data.profile === "basic-boards";
  const fullLibrary = data.profile === "full-library";
  const resume = data.resume === true;
  if (resume && (!fullLibrary || data.join))
    throw new Error("重开验证仅适用于已经初始化的完整资料库");
  const scope = data.dataScope as Record<string, unknown> | undefined;
  const dataScope =
    resume &&
    typeof scope?.profile === "string" &&
    /^[0-9a-f]{64}$/.test(scope.profile) &&
    typeof scope.schemaRevision === "number" &&
    Number.isSafeInteger(scope.schemaRevision) &&
    scope.schemaRevision > 0
      ? { profile: scope.profile, schemaRevision: scope.schemaRevision }
      : undefined;
  if (resume && !dataScope) throw new Error("重开验证缺少原数据范围");
  if (
    basicBoards &&
    (tables.size !== whiteboardValidationTables.length ||
      whiteboardValidationTables.some(name => !tables.has(name)))
  )
    throw new Error("白板复制验证范围无效");
  if (
    (basicNotes || resourceNotes) &&
    (tables.size !== (resourceNotes ? resourceNoteValidationTables : noteValidationTables).length ||
      (resourceNotes ? resourceNoteValidationTables : noteValidationTables).some(
        name => !tables.has(name)
      ))
  )
    throw new Error("正文复制验证范围无效");
  if (
    basicTodos &&
    (!tables.has("todo_item") ||
      !tables.has("todo_group") ||
      [...tables].some(name => !["todo_item", "todo_group", "home_panel_layout"].includes(name)))
  )
    throw new Error("普通待办验证范围无效");
  return {
    database: data.database,
    registration: {
      configuration: { source: data.source, epoch: data.epoch, actor: data.actor },
      schemaRevision: fullLibrary ? SCHEMA_REVISION : 1,
      dataScope,
      join: data.join,
      provider: async () => new LoopbackReplicaProvider(endpoint, token),
      validationTables: [...tables].sort(),
      resourceDirectory: join(PathUtil.getAppDir(), "replica-resources", data.database),
      // 重开验证和正式登记共用后台规划，缺失原身份时不能自动新建基线。
      storeOptions: resume ? { initialization: "resume" } : undefined,
      validateConnection: dataScope
        ? database => {
            const exists = database
              .prepare(
                `SELECT 1 FROM replica_state s
                 JOIN library_identity i ON i.id=1 AND i.source_id=s.source_id
                 JOIN replica_schema_versions v ON v.profile_hash=? AND v.schema_revision=?
                 WHERE s.id='main' AND s.source_id=? AND s.epoch=? AND s.actor_id=?`
              )
              .get(
                dataScope.profile,
                dataScope.schemaRevision,
                data.source,
                data.epoch,
                data.actor
              );
            if (!exists) throw new Error("重开验证资料库与原复制身份不一致");
          }
        : basicTodos
          ? database => {
              const unsupported =
                "type IS NOT 'normal' OR coalesce(description_content_id,0)<>0 OR due_at IS NOT NULL OR start_at IS NOT NULL OR remind_before IS NOT NULL";
              if (database.prepare(`SELECT 1 FROM todo_item WHERE ${unsupported} LIMIT 1`).get())
                throw new Error("复制验证仅支持无正文、无日期、无提醒的普通待办，原数据保留");
              for (const action of ["INSERT", "UPDATE"])
                database.exec(`CREATE TEMP TRIGGER IF NOT EXISTS tau_replica_validation_todo_${action.toLowerCase()} BEFORE ${action} ON main.todo_item
            WHEN NEW.type IS NOT 'normal' OR coalesce(NEW.description_content_id,0)<>0 OR NEW.due_at IS NOT NULL OR NEW.start_at IS NOT NULL OR NEW.remind_before IS NOT NULL
            BEGIN SELECT RAISE(ABORT,'复制验证仅支持无正文、无日期、无提醒的普通待办');END`);
            }
          : basicNotes || resourceNotes
            ? database => validateNoteConnection(database, data.join === true)
            : basicBoards
              ? database => validateWhiteboardConnection(database, data.join === true)
              : undefined,
      policies(catalog) {
        if (basicNotes || resourceNotes)
          return noteValidationPolicies(catalog, true, resourceNotes);
        if (basicBoards) return whiteboardValidationPolicies(catalog);
        const audit = auditMainReplicationCatalog(catalog);
        if (fullLibrary) {
          const facts = Object.entries(audit.policies)
            .filter(([, policy]) => (policy.scope ?? "fact") === "fact")
            .map(([name]) => name);
          if (
            audit.issues.some(issue => issue.code !== "pending") ||
            tables.size !== facts.length ||
            facts.some(name => !tables.has(name))
          )
            throw new Error("完整复制验证必须保留全部声明与事实范围");
          return audit.policies;
        }
        for (const name of tables)
          if (
            !audit.policies[name] ||
            (audit.policies[name].scope ?? "fact") !== "fact" ||
            audit.issues.some(
              issue =>
                issue.table === name &&
                !(basicTodos && name === "todo_item" && issue.code === "pending")
            )
          )
            throw new Error(`验证范围尚未具备复制声明: ${name}`);
        const policies: Record<string, TablePolicy> = Object.fromEntries(
          catalog.map(table => [
            table.name,
            tables.has(table.name)
              ? audit.policies[table.name]
              : ({ scope: "local" } satisfies TablePolicy),
          ])
        );
        if (basicTodos) {
          const policy = policies.todo_item;
          policies.todo_item = {
            ...policy,
            columnScopes: { ...policy.columnScopes, description_content_id: "local" },
            references: policy.references?.filter(
              reference => !reference.columns.includes("description_content_id")
            ),
          };
        }
        return policies;
      },
    },
  };
}
