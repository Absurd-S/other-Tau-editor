// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import PluginKvTable from "../tables/plugin-kv";
import MAIN_SCHEMA_SQL from "../../../../../../packages/db-schema/schema/main.sql?raw";
import PluginRecordTable from "../tables/plugin-records";
import {
  readPluginStorageValues,
  commitPluginStorageValues,
  readPluginStorageReadiness,
} from "@tau/database-replication/main/plugin-storage-values";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";

const scope = { databaseName: ":memory:", pluginId: "tau.questions", collection: "groups" };
const indexes = { sortIndex: "number", isDefault: "boolean" } as const;
const OLDEST = [{ builtin: "createdAt", direction: "asc" as const }];

describe("PluginRecordTable", () => {
  let db: Database.Database;
  let seq = 0;
  const insert = (data: Record<string, unknown>, extra: Partial<typeof scope> = {}) =>
    PluginRecordTable.insert(db, { ...scope, ...extra, id: `id-${++seq}`, data, indexes });

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(MAIN_SCHEMA_SQL);
  });
  afterEach(() => db.close());

  it("未启用库保留旧插件写法，启用后无声明的创建、更新和删除在事务内拒绝且保留原值", () => {
    const legacy = insert({ secret: "local-only" });
    PluginRecordTable.update(db, {
      ...scope,
      id: legacy.id,
      data: { secret: "old-plugin-still-works" },
    });
    const removed = insert({ old: true });
    PluginRecordTable.remove(db, { ...scope, id: removed.id });
    db.exec(
      "INSERT INTO replica_state VALUES('main','source','epoch','profile','actor',0,0,0,x'00',x'00')"
    );
    const before = db.prepare("SELECT * FROM plugin_records ORDER BY id").all();
    expect(() => insert({ new: true })).toThrow("PLUGIN_STORAGE_DECLARATION_REQUIRED");
    expect(() =>
      PluginRecordTable.update(db, { ...scope, id: legacy.id, data: { secret: "changed" } })
    ).toThrow("PLUGIN_STORAGE_DECLARATION_REQUIRED");
    expect(() => PluginRecordTable.remove(db, { ...scope, id: legacy.id })).toThrow(
      "PLUGIN_STORAGE_DECLARATION_REQUIRED"
    );
    expect(db.prepare("SELECT * FROM plugin_records ORDER BY id").all()).toEqual(before);
    expect(PluginRecordTable.get(db, { ...scope, id: legacy.id })?.data).toEqual({
      secret: "old-plugin-still-works",
    });
    const storage = { version: 1 },
      declared = PluginRecordTable.insert(db, {
        ...scope,
        id: "declared",
        data: { value: 1 },
        storage,
      });
    expect(() =>
      PluginRecordTable.update(db, { ...scope, id: declared.id, data: { value: 2 } })
    ).toThrow("PLUGIN_STORAGE_DECLARATION_REQUIRED");
    PluginRecordTable.update(db, { ...scope, id: declared.id, data: { value: 2 }, storage });
    expect(PluginRecordTable.get(db, { ...scope, id: declared.id })?.data).toEqual({ value: 2 });
    PluginRecordTable.remove(db, { ...scope, id: declared.id, storage });
    expect(PluginRecordTable.get(db, { ...scope, id: declared.id })).toBeNull();
    expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
  });

  it("声明预检按插件聚合实体、记录及删除快照，不读取或返回业务载荷", () => {
    insert({ privateValue: "do-not-export" }, { pluginId: "legacy.alpha" });
    insert({ privateValue: "do-not-export" }, { pluginId: "legacy.beta" });
    db.exec(
      "INSERT INTO plugin_entities(id,plugin_id,kind,key,content_id,create_time,update_time)VALUES(7,'legacy.alpha','arbitrary','original',0,1,1);INSERT INTO plugin_operations(plugin_id,action,entity,entity_id,payload,create_time)VALUES('legacy.alpha','delete','plugin-entity','7','not-json',1),('legacy.alpha','delete','todo','8','{}',1)"
    );
    PluginRecordTable.insert(db, {
      ...scope,
      pluginId: "declared.gamma",
      id: "declared",
      data: { privateValue: "do-not-export" },
      storage: { version: 1 },
    });
    const before = db.prepare("SELECT total_changes()").pluck().get();
    expect(readPluginStorageReadiness(db)).toEqual({
      declarationRequired: false,
      undeclared: [
        { pluginId: "legacy.alpha", entities: 1, records: 1, operations: 1, total: 3 },
        { pluginId: "legacy.beta", entities: 0, records: 1, operations: 0, total: 1 },
      ],
    });
    expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
    db.prepare(
      "INSERT INTO schema_meta(key,value,updated_at)VALUES('replica_plugin_local_readonly',?,0)"
    ).run(JSON.stringify({ invalid: "legacy.alpha" }));
    expect(
      readPluginStorageReadiness(db).undeclared.map(item => [
        item.pluginId,
        item.localReadOnly ?? false,
      ])
    ).toEqual([
      ["legacy.alpha", false],
      ["legacy.beta", false],
    ]);
  });

  it.each(["UTF-8", "UTF-16le", "UTF-16be"])(
    "声明迁移按原行见证整页回滚，重试保留原文本与未知列且不能跨插件接纳：%s",
    encoding => {
      db.close();
      db = new Database(":memory:");
      db.pragma(`encoding='${encoding}'`);
      db.exec(MAIN_SCHEMA_SQL);
      db.exec("ALTER TABLE plugin_records ADD COLUMN vendor_old BLOB");
      const a = insert({ oldOwner: "7" }),
        b = insert({ oldOwner: "8" });
      db.prepare("UPDATE plugin_records SET vendor_old=? WHERE id=?").run(
        Buffer.from([0, 255, 128]),
        a.id
      );
      const storageScope = { type: "record" as const, name: scope.collection };
      const before = db.prepare("SELECT * FROM plugin_records ORDER BY id").all();
      const candidates = readPluginStorageValues(db, "library", scope.pluginId, storageScope, 1);
      const updates = candidates.map(original => ({
        original,
        migrated: { value: { customOwner: JSON.parse(original.raw).oldOwner } },
      }));
      const declaration = {
        version: 1,
        references: [{ path: ["customOwner"], kind: "card" as const }],
      };
      db.exec(
        "INSERT INTO replica_state VALUES('main','source','epoch','profile','actor',0,0,0,x'00',x'00')"
      );
      db.exec(
        `CREATE TEMP TRIGGER fail_plugin_migration BEFORE UPDATE ON plugin_records WHEN NEW.id='${b.id}' BEGIN SELECT RAISE(ABORT,'migration failed'); END`
      );
      expect(() =>
        commitPluginStorageValues(db, "library", scope.pluginId, storageScope, declaration, updates)
      ).toThrow("migration failed");
      expect(db.prepare("SELECT * FROM plugin_records ORDER BY id").all()).toEqual(before);
      expect(db.prepare("SELECT count(*) FROM local_recovery_records").pluck().get()).toBe(0);
      db.exec("DROP TRIGGER fail_plugin_migration");
      expect(() =>
        commitPluginStorageValues(db, "library", "other", storageScope, declaration, updates)
      ).toThrow("不属于当前范围");
      db.prepare("UPDATE plugin_records SET update_time=update_time+1 WHERE id=?").run(a.id);
      expect(() =>
        commitPluginStorageValues(db, "library", scope.pluginId, storageScope, declaration, updates)
      ).toThrow("旧值已变化");
      const fresh = readPluginStorageValues(db, "library", scope.pluginId, storageScope, 1);
      commitPluginStorageValues(
        db,
        "library",
        scope.pluginId,
        storageScope,
        declaration,
        fresh.map(original => ({
          original,
          migrated: { value: { customOwner: JSON.parse(original.raw).oldOwner } },
        }))
      );
      expect(readPluginStorageValues(db, "library", scope.pluginId, storageScope, 1)).toEqual([]);
      expect(
        db
          .prepare("SELECT json_extract(data,'$.customOwner') FROM plugin_records ORDER BY id")
          .pluck()
          .all()
      ).toEqual(["7", "8"]);
      expect(
        db.prepare("SELECT vendor_old FROM plugin_records WHERE id=?").pluck().get(a.id)
      ).toEqual(Buffer.from([0, 255, 128]));
      const originals = new RecoveryRowStore(db, "library", new Set(["plugin_records"]), "local");
      const packets = db.prepare("SELECT id FROM local_recovery_records").pluck().all() as string[];
      expect(db.prepare("SELECT id FROM recovery_records").all()).toEqual([]);
      expect(
        packets
          .map(id => {
            const packet = originals.read(id),
              value =
                packet.values[packet.header.columns.findIndex(column => column.name === "data")];
            if (value?.type !== "text") throw new Error("原行缺少文本");
            return new TextDecoder(packet.header.encoding.toLowerCase(), { fatal: true }).decode(
              value.bytes
            );
          })
          .sort()
      ).toEqual(fresh.map(row => row.raw).sort());
    }
  );

  it("插件迁移能收到包含原始 BOM 的完整旧文本", () => {
    const record = insert({ legacy: true });
    const raw = '\ufeff{"legacy":true}';
    db.prepare("UPDATE plugin_records SET data=? WHERE id=?").run(raw, record.id);
    const [original] = readPluginStorageValues(
      db,
      "library",
      scope.pluginId,
      { type: "record", name: scope.collection },
      1
    );
    expect(original?.raw).toBe(raw);
  });

  it("按插件与集合隔离；修改与删除校验 revision", () => {
    const record = insert({ title: "默认", sortIndex: 1, isDefault: true });
    expect(record).toMatchObject({ collection: "groups", data: { title: "默认", sortIndex: 1 } });
    expect(PluginRecordTable.get(db, { ...scope, pluginId: "other", id: record.id })).toBeNull();
    expect(PluginRecordTable.get(db, { ...scope, collection: "events", id: record.id })).toBeNull();
    expect(() => insert({ sortIndex: "1" })).toThrow("number");
    expect(() =>
      PluginRecordTable.insert(db, { ...scope, id: record.id, data: {}, indexes })
    ).toThrow("PLUGIN_CONFLICT:");
    expect(() => PluginRecordTable.insert(db, { ...scope, id: "a b", data: {} })).toThrow("ID");

    const updated = PluginRecordTable.update(db, {
      ...scope,
      id: record.id,
      data: { title: "改名", sortIndex: 2 },
      expectedRevision: record.revision,
      indexes,
    });
    expect(updated.data).toEqual({ title: "改名", sortIndex: 2 });
    expect(updated.revision).not.toBe(record.revision);
    expect(() =>
      PluginRecordTable.remove(db, { ...scope, id: record.id, expectedRevision: record.revision })
    ).toThrow("PLUGIN_CONFLICT:");
    db.prepare("UPDATE plugin_records SET data=? WHERE id=?").run('{"sortIndex":3}', record.id);
    expect(() =>
      PluginRecordTable.update(db, {
        ...scope,
        id: record.id,
        data: { sortIndex: 4 },
        expectedRevision: updated.revision,
        indexes,
      })
    ).toThrow("PLUGIN_CONFLICT:");
    expect(() =>
      PluginRecordTable.remove(db, { ...scope, id: record.id, expectedRevision: updated.revision })
    ).toThrow("PLUGIN_CONFLICT:");
    const received = PluginRecordTable.get(db, { ...scope, id: record.id })!;
    PluginRecordTable.remove(db, { ...scope, id: record.id, expectedRevision: received.revision });
    expect(PluginRecordTable.get(db, { ...scope, id: record.id })).toBeNull();
    // 不进「最近删除」
    expect(db.prepare("SELECT COUNT(*) AS n FROM plugin_operations").get()).toEqual({ n: 0 });
  });

  it("按索引字段筛选、排序、计数与翻页", () => {
    insert({ sortIndex: 3 });
    insert({ sortIndex: 1, isDefault: true });
    insert({ sortIndex: 2 });
    insert({ sortIndex: 9 }, { collection: "events" });
    const order = [{ field: "sortIndex", type: "number" as const, direction: "asc" as const }];
    const first = PluginRecordTable.query(db, { ...scope, query: { orderBy: order, limit: 2 } });
    const rest = PluginRecordTable.query(db, {
      ...scope,
      query: { orderBy: order, limit: 2, cursor: first.cursor },
    });
    expect([...first.items, ...rest.items].map(item => item.data.sortIndex)).toEqual([1, 2, 3]);
    expect(
      PluginRecordTable.count(db, {
        ...scope,
        where: [{ field: "isDefault", type: "boolean", op: "eq", value: true }],
      })
    ).toBe(1);
    expect(
      PluginRecordTable.query(db, { ...scope, query: { orderBy: OLDEST, limit: 10 } }).items
    ).toHaveLength(3);
  });

  it("清除数据时只移除选中插件的记录", () => {
    const own = insert({});
    const other = insert({}, { pluginId: "other" });
    PluginKvTable.clear(db, scope);
    expect(PluginRecordTable.get(db, { ...scope, id: own.id })).toBeNull();
    expect(PluginRecordTable.get(db, { ...scope, pluginId: "other", id: other.id })).toEqual(other);
  });
});
