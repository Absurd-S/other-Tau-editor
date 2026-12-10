import type Database from "better-sqlite3";
import {
  readPluginStorageDeclaration,
  validatePluginStorageValue,
  type PluginStorageDeclaration,
  type PluginStorageScope,
  type PluginStoredValue,
  type PluginStorageUpdate,
} from "@tau/db-schema/plugin-storage";
import { canonicalJson } from "@tau/db-schema/replication";
import { RecoveryRowStore } from "../recovery-rows";
import { createHash } from "../crypto";
import readinessSql from "@tau/db-schema/src/plugin-storage-readiness.sql?raw";

export interface PluginStorageReadiness {
  readonly declarationRequired: boolean;
  readonly undeclared: readonly {
    pluginId: string;
    entities: number;
    records: number;
    operations: number;
    total: number;
    localReadOnly?: true;
  }[];
}

export function pluginStorageDeclarationRequired(db: Database.Database): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state'").get() &&
    db.prepare("SELECT 1 FROM replica_state LIMIT 1").get()
  );
}

export function readPluginStorageReadiness(db: Database.Database): PluginStorageReadiness {
  return db
    .transaction(() => {
      const rows = db.prepare(readinessSql).safeIntegers(false).all() as {
        plugin_id: string;
        entities: number;
        records: number;
        operations: number;
        total: number;
        local_readonly: number;
      }[];
      if (
        rows.some(
          row =>
            typeof row.plugin_id !== "string" ||
            [row.entities, row.records, row.operations, row.total].some(
              value => !Number.isSafeInteger(value) || value < 0
            )
        )
      )
        throw new Error("PLUGIN_STORAGE_READINESS_INVALID: 插件存储预检材料无效，原数据保留");
      return {
        declarationRequired: pluginStorageDeclarationRequired(db),
        undeclared: rows.map(({ plugin_id, local_readonly, ...counts }) => ({
          pluginId: plugin_id,
          ...counts,
          ...(local_readonly ? { localReadOnly: true as const } : {}),
        })),
      };
    })
    .deferred();
}

export function confirmPluginStorageReadOnly(
  db: Database.Database,
  plugins: readonly string[]
): void {
  if (
    !Array.isArray(plugins) ||
    plugins.some(id => typeof id !== "string" || !id || id.length > 128) ||
    new Set(plugins).size !== plugins.length
  )
    throw new Error("PLUGIN_STORAGE_SELECTION_INVALID: 请重新读取插件准备清单");
  db.transaction(() => {
    if (pluginStorageDeclarationRequired(db))
      throw new Error("PLUGIN_STORAGE_SELECTION_INVALID: 已启用资料库不能更换首次准备选择");
    const pending = new Set(readPluginStorageReadiness(db).undeclared.map(item => item.pluginId));
    if (plugins.some(id => !pending.has(id)))
      throw new Error("PLUGIN_STORAGE_SELECTION_INVALID: 插件准备清单已变化，请刷新");
    db.prepare(
      "INSERT INTO schema_meta(key,value,updated_at) VALUES('replica_plugin_local_readonly',?,0) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value"
    ).run(JSON.stringify([...plugins].sort()));
  }).immediate();
}

export function assertPluginStorageReady(readiness: PluginStorageReadiness | undefined): void {
  const missing = readiness?.undeclared.filter(item => !item.localReadOnly) ?? [];
  if (missing.length)
    throw new Error(
      `PLUGIN_STORAGE_PREPARATION_REQUIRED: 请在插件页更新或启用插件完成存储声明迁移，或明确仅留本机只读：${missing.map(item => item.pluginId).join("、")}`
    );
}

export function assertPluginStorageDeclaration(
  db: Database.Database,
  incoming: PluginStorageDeclaration | undefined
): boolean {
  const required = pluginStorageDeclarationRequired(db);
  if (incoming == null && required)
    throw new Error(
      "PLUGIN_STORAGE_DECLARATION_REQUIRED: 此资料库已启用自动同步，请在插件页更新或启用插件完成存储声明迁移；当前旧版本只可读取"
    );
  return required;
}

export function assertPluginStorageMutation(
  db: Database.Database,
  current: string | null,
  incoming: PluginStorageDeclaration | undefined
): void {
  if (assertPluginStorageDeclaration(db, incoming)) assertPluginStorageVersion(current, incoming);
}

export function pluginStorageRevision(...fields: readonly string[]): string {
  const hash = createHash("sha256");
  for (const field of fields)
    hash.update(`${new TextEncoder().encode(field).length}:`).update(field);
  return hash.digest("hex");
}

export function pluginStorageLocation(scope: PluginStorageScope) {
  if (
    !scope ||
    !["entity", "record"].includes(scope.type) ||
    typeof scope.name !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(scope.name)
  )
    throw new Error("插件存储范围无效");
  return scope.type === "entity"
    ? { table: "plugin_entities", selector: "kind", value: "meta" }
    : { table: "plugin_records", selector: "collection", value: "data" };
}

function storageLocations(scope: PluginStorageScope) {
  const active = pluginStorageLocation(scope);
  const locations = [
    {
      ...active,
      storage: "storage_contract",
      logicalKey: scope.type === "entity" ? '"key"' : "NULL",
      condition: "1",
      prefix: "",
    },
  ];
  if (scope.type === "entity") {
    const payload = "CASE WHEN json_valid(payload) THEN payload ELSE '{}' END";
    const field = (name: string) => `json_extract(${payload},'$.row.${name}')`;
    locations.push({
      table: "plugin_operations",
      selector: field("kind"),
      value: field("meta"),
      storage: field("storage_contract"),
      logicalKey: field("key"),
      condition: `entity='plugin-entity' AND action='delete' AND ${field("plugin_id")}=plugin_id`,
      prefix: "operation:",
    });
  }
  return locations;
}

export function assertPluginStorageVersion(
  current: string | null,
  incoming: PluginStorageDeclaration | undefined
) {
  if (!incoming) {
    if (current !== null) throw new Error("插件未声明当前数据版本，原值保留");
    return;
  }
  const next = readPluginStorageDeclaration(incoming);
  if (
    current === null ||
    canonicalJson(readPluginStorageDeclaration(JSON.parse(current))) !== canonicalJson(next)
  )
    throw new Error("插件存储声明已变化，请先完成插件提供的迁移");
}

export function readPluginStorageValues(
  db: Database.Database,
  source: string,
  plugin: string,
  scope: PluginStorageScope,
  version: number
): PluginStoredValue[] {
  if (!plugin || !Number.isSafeInteger(version) || version < 1)
    throw new Error("插件存储版本或归属无效");
  const locations = storageLocations(scope);
  return db.transaction(() => {
    const originals = new RecoveryRowStore(
      db,
      source,
      new Set(locations.map(location => location.table))
    );
    const decoder = new TextDecoder(String(db.pragma("encoding", { simple: true })).toLowerCase(), {
      fatal: true,
      ignoreBOM: true,
    });
    const result: PluginStoredValue[] = [];
    for (const location of locations) {
      const rows = db
        .prepare(
          `SELECT id,CAST(${location.value} AS BLOB) AS bytes,${location.storage} AS storage_contract,${location.logicalKey} AS logical_key FROM ${location.table} WHERE ${location.condition} AND plugin_id=? AND ${location.selector}=? AND (${location.storage} IS NULL OR CASE WHEN json_valid(${location.storage}) THEN COALESCE(json_extract(${location.storage},'$.version'),0) ELSE 0 END<>?) ORDER BY id LIMIT ?`
        )
        .safeIntegers(true)
        .all(plugin, scope.name, version, 64 - result.length) as {
        id: string | bigint;
        bytes: unknown;
        storage_contract: string | null;
        logical_key: string | null;
      }[];
      for (const row of rows) {
        const key = scope.type === "entity" ? BigInt(row.id) : String(row.id),
          bytes = row.bytes;
        if (!ArrayBuffer.isView(bytes)) throw new Error("插件旧值不是原文本，原行保留");
        const raw = decoder.decode(
          new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        );
        result.push({
          id: `${location.prefix}${row.id}`,
          raw,
          ...(row.logical_key === null ? {} : { key: row.logical_key }),
          version:
            row.storage_contract === null
              ? 0
              : (readPluginStorageDeclaration(JSON.parse(row.storage_contract)).version ?? 1),
          revision: originals.fingerprint({ table: location.table, key: [key] }),
        });
      }
    }
    return result;
  })();
}

export function commitPluginStorageValues(
  db: Database.Database,
  source: string,
  plugin: string,
  scope: PluginStorageScope,
  input: PluginStorageDeclaration,
  updates: readonly PluginStorageUpdate[]
) {
  const declaration = readPluginStorageDeclaration(input),
    version = declaration.version ?? 1,
    locations = storageLocations(scope);
  if (
    !plugin ||
    !updates.length ||
    updates.length > 64 ||
    new Set(updates.map(update => update.original.id)).size !== updates.length
  )
    throw new Error("插件存储迁移页无效");
  return db
    .transaction(() => {
      const originals = new RecoveryRowStore(
        db,
        source,
        new Set(locations.map(location => location.table)),
        "local"
      );
      for (const update of updates) {
        const location =
          locations.find(
            location => location.prefix && update.original.id.startsWith(location.prefix)
          ) ?? locations[0]!;
        const id = update.original.id.slice(location.prefix.length);
        const key = scope.type === "entity" ? BigInt(id) : id;
        const owner = db
          .prepare(
            `SELECT plugin_id,${location.selector} AS scope,${location.storage} AS storage_contract FROM ${location.table} WHERE ${location.condition} AND id=?`
          )
          .get(key) as
          | { plugin_id: string; scope: string; storage_contract: string | null }
          | undefined;
        if (!owner || owner.plugin_id !== plugin || owner.scope !== scope.name)
          throw new Error("插件迁移原行不属于当前范围");
        if (
          originals.fingerprint({ table: location.table, key: [key] }) !== update.original.revision
        )
          throw new Error("插件旧值已变化，原资料保留，请重试");
        const currentVersion =
          owner.storage_contract === null
            ? 0
            : (readPluginStorageDeclaration(JSON.parse(owner.storage_contract)).version ?? 1);
        if (currentVersion !== update.original.version || currentVersion >= version)
          throw new Error("插件迁移不能降级或覆盖同一版本");
        if (
          !update.migrated.value ||
          typeof update.migrated.value !== "object" ||
          Array.isArray(update.migrated.value)
        )
          throw new Error("插件迁移结果必须是对象");
        validatePluginStorageValue(update.migrated.value, declaration);
        const value = canonicalJson(update.migrated.value);
        if (value.length > 64 * 1024) throw new Error("插件迁移结果超过64KB");
        if (
          update.migrated.key !== undefined &&
          (scope.type !== "entity" ||
            typeof update.migrated.key !== "string" ||
            !update.migrated.key ||
            update.migrated.key.length > 200)
        )
          throw new Error("插件迁移逻辑键无效");
        originals.capture(
          { table: location.table, key: [key] },
          "plugin-storage-version",
          `${plugin}:${scope.type}:${scope.name}`
        );
        if (location.prefix) {
          db.prepare(
            "UPDATE plugin_operations SET payload=json_set(payload,'$.row.meta',?,'$.row.storage_contract',?) WHERE id=?"
          ).run(value, canonicalJson(declaration), key);
          if (update.migrated.key !== undefined)
            db.prepare(
              "UPDATE plugin_operations SET payload=json_set(payload,'$.row.key',?) WHERE id=?"
            ).run(update.migrated.key, key);
        } else
          db.prepare(
            `UPDATE ${location.table} SET ${location.value}=?,storage_contract=?${scope.type === "entity" ? ',"key"=COALESCE(?,"key")' : ""} WHERE id=?`
          ).run(
            value,
            canonicalJson(declaration),
            ...(scope.type === "entity" ? [update.migrated.key ?? null] : []),
            key
          );
      }
    })
    .immediate();
}
