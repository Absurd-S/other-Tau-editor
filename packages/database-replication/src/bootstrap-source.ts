import { isReplicaBytes } from "./bytes";
import type Database from "better-sqlite3";
import {
  canonicalJson,
  naturalRowKey,
  replicationTable,
  sqlValue,
  type LogicalRow,
  type ReplicaCodecs,
  type ReplicationProfile,
  type ReplicationTable,
  type RowReference,
  type SqlValue,
} from "@tau/db-schema/replication";
import { bootstrapPage, referenceReader } from "./capture";
import { quoteIdentifier } from "./catalog";
import { randomUUID } from "./crypto";
import type { CapturedRow, NativeScalar, ReplicaDriver } from "./driver";
import type { LocalRows } from "./local-rows";
import {
  bindValue,
  localKey,
  needsRetiredAddress,
  persistBindings,
  type IdentityBinding,
} from "./physical";
import { ReplicaIdentities } from "./reference-storage";
import { checkBootstrapReferences, encodeReplicaSqlFields, replicaSqlReader } from "./sql-fields";
import type { ReplicaProgressListener } from "./progress";
import { encodeStoredKey } from "./stored-values";

const selection = "_tau_bootstrap_selection";

/** 仅在同一基线事务内复用命中的短单列主键。保留 SQLite 返回的实际类型和拼写。 */
function baselineReferenceReader(db: Database.Database): ReturnType<typeof referenceReader> {
  const read = referenceReader(db);
  const cache = new Map<ReplicationTable, Map<string, Record<string, NativeScalar>>>();
  let count = 0;
  return (table, columns, values) => {
    const key = values[0];
    if (
      table.primaryKey.length !== 1 ||
      columns.length !== 1 ||
      columns[0] !== table.primaryKey[0] ||
      values.length !== 1 ||
      !key ||
      (key.kind !== "integer" && key.kind !== "text") ||
      key.value.length > 256
    )
      return read(table, columns, values);
    const token = key.kind + ":" + key.value;
    let entries = cache.get(table);
    const known = entries?.get(token);
    if (known) return known;
    const found = read(table, columns, values);
    if (found && count < 8192) {
      if (!entries) {
        entries = new Map();
        cache.set(table, entries);
      }
      entries.set(token, found);
      count++;
    }
    return found;
  };
}

/** 首次基线只在同一事务快照中暂存地址，完整逻辑行沿共同捕获规则分批落盘。 */
export function seedBootstrapSource(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  checkpoint: string,
  codecs: ReplicaCodecs,
  local: LocalRows,
  append: (rows: readonly LogicalRow[]) => void,
  progress?: ReplicaProgressListener
): void {
  const db = driver.db;
  if (!db.inTransaction) throw new Error("首次复制基线需要外层事务");
  db.exec(
    `CREATE TEMP TABLE ${selection}(table_name TEXT NOT NULL,local_key BLOB NOT NULL,PRIMARY KEY(table_name,local_key))WITHOUT ROWID`
  );
  try {
    const identities = new ReplicaIdentities(db),
      choose = db.prepare(`INSERT INTO temp.${selection} VALUES(?,?)`),
      selected = db.prepare(`SELECT 1 FROM temp.${selection} WHERE table_name=? AND local_key=?`),
      queries = new Map<string, Database.Statement>(),
      readers = new Map<string, ReturnType<typeof replicaSqlReader>>();
    const statement = (sql: string) => {
      let query = queries.get(sql);
      if (!query) {
        query = db.prepare(sql);
        queries.set(sql, query);
      }
      return query;
    };
    const reader = (table: ReplicationTable) => {
      let value = readers.get(table.name);
      if (!value) {
        value = replicaSqlReader(db, table);
        readers.set(table.name, value);
      }
      return value;
    };
    const key = (table: ReplicationTable, values: readonly NativeScalar[]) =>
      table.primaryKey.map(column =>
        sqlValue(values[table.columns.findIndex(item => item.name === column)]!)
      );
    const sourceRows = function* (table: ReplicationTable): Generator<NativeScalar[]> {
      const keys = table.primaryKey.map(quoteIdentifier).join(","),
        sql = reader(table).select;
      const first = statement(`${sql} ORDER BY ${keys} LIMIT 1`).raw();
      const next = statement(
        `${sql} WHERE (${keys})>(${table.primaryKey.map(() => "?").join(",")}) ORDER BY ${keys} LIMIT 1`
      ).raw();
      let row = first.get() as NativeScalar[] | undefined;
      while (row) {
        const address = key(table, row);
        yield row;
        row = next.get(...address.map(bindValue)) as NativeScalar[] | undefined;
      }
    };
    const includes = (name: string, key: readonly SqlValue[]) =>
      Boolean(selected.get(name, encodeStoredKey(key)));
    const physical = (table: ReplicationTable, key: readonly SqlValue[]) => {
      const sql = reader(table);
      const row = statement(
        `${sql.select} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
      )
        .raw()
        .get(...key.map(bindValue)) as NativeScalar[] | undefined;
      return row && sql.decode(row);
    };
    progress?.({ stage: "scanning" });
    const counts = new Map<string, number>();
    const readTarget = baselineReferenceReader(db);
    const exists = (name: string, columns: readonly string[], values: readonly SqlValue[]) =>
      !!readTarget(replicationTable(profile, name), columns, values);
    let selectedRows = 0;
    for (const table of profile.tables) {
      const sql = reader(table);
      const fields = table.fields.filter(
        field =>
          (field.reference && field.reference.required !== false) ||
          field.jsonReferences?.some(ref => ref.required !== false) ||
          (field.codec &&
            codecs[field.codec]?.sqlReferences &&
            field.codecReferences?.some(ref => ref.required))
      );
      // 未参与核验的大字段（例如历史正文快照）不在扫描时再编码为十六进制。
      const names = new Set([
        ...table.primaryKey,
        ...fields.flatMap(field => [...field.columns, field.reference?.discriminator]),
      ]);
      const fullRow = fields.some(field => field.codec && codecs[field.codec]?.prepareSql);
      const columns = table.columns.flatMap(({ name }, index) =>
        fullRow || names.has(name) ? [{ name, index }] : []
      );
      const start = selectedRows;
      progress?.({
        stage: "scanning",
        table: table.name,
        completed: selectedRows,
        rowsCompleted: 0,
      });
      for (const raw of sourceRows(table)) {
        if (local.isLocal(table, local.row(table, raw.slice(0, table.columns.length)))) continue;
        const values = sql.decode(raw),
          address = key(table, values);
        if (fields.length)
          checkBootstrapReferences(
            profile,
            table,
            fields,
            Object.fromEntries(
              columns.map(({ name, index }) => {
                const value = values[index];
                if (value === undefined) throw new Error("复制字段列缺失");
                return [name, sqlValue(value)];
              })
            ),
            codecs,
            exists
          );
        choose.run(table.name, encodeStoredKey(address));
        selectedRows++;
        if (selectedRows % 1024 === 0)
          progress?.({
            stage: "scanning",
            table: table.name,
            completed: selectedRows,
            rowsCompleted: selectedRows - start,
          });
        if (
          table.identity === "allocated" &&
          (!table.slotKey ||
            values[table.columns.findIndex(column => column.name === table.slotKey)] === null)
        )
          identities.persist([
            { ref: { table: table.name, key: randomUUID(), birth: checkpoint }, local: address },
          ]);
      }
      counts.set(table.name, selectedRows - start);
    }
    const resolving = new Set<string>();
    const bind = (
      name: string,
      address: readonly SqlValue[],
      required: boolean
    ): IdentityBinding => {
      const known = identities.binding(name, address);
      if (known) return known;
      const table = replicationTable(profile, name),
        present = includes(name, address);
      if (!present && required) throw new Error("数据行尚未加入复制基线");
      let ref: RowReference;
      if (!present && needsRetiredAddress(table)) {
        ref = {
          table: name,
          key: `retired:${canonicalJson(["seed", "seed", "seed", address])}`,
          birth: "retired",
        };
      } else {
        const id = localKey(name, address);
        if (resolving.has(id)) throw new Error("自然主键互相引用，无法推断稳定身份");
        resolving.add(id);
        try {
          let fields;
          if (!present) {
            fields = Object.fromEntries(
              table.keyFields.map(id => {
                const field = table.fields.find(field => field.id === id);
                if (!field || field.reference) throw new Error("历史自然键引用需要已有身份映射");
                return [
                  id,
                  {
                    kind: "values" as const,
                    values: field.columns.map(column => {
                      const value = address[table.primaryKey.indexOf(column)];
                      if (!value) throw new Error("历史自然键列缺失");
                      return value;
                    }),
                  },
                ];
              })
            );
          } else {
            const values = physical(table, address);
            if (!values) throw new Error("首次基线的原物理行缺失");
            const row = Object.fromEntries(
              table.columns.map((column, index) => [column.name, sqlValue(values[index]!)])
            );
            fields = encodeReplicaSqlFields(
              profile,
              {
                ...table,
                fields: table.fields.filter(
                  field =>
                    table.keyFields.includes(field.id) ||
                    table.unorderedReferences?.some(pair =>
                      pair.some(column => field.columns.includes(column))
                    )
                ),
              },
              row,
              codecs,
              { actor: "seed", event: checkpoint, clock: "0", sequence: "0" },
              resolve
            );
          }
          ref = { table: name, key: naturalRowKey(table, fields), birth: "keyed" };
        } finally {
          resolving.delete(id);
        }
      }
      const result = { ref, local: address };
      if (!present && needsRetiredAddress(table)) persistBindings(db, [result], profile);
      else identities.persist([result]);
      return result;
    };
    const resolve = (
      name: string,
      columns: readonly string[],
      values: readonly SqlValue[],
      required: boolean
    ): RowReference | undefined => {
      const table = replicationTable(profile, name);
      const found = readTarget(table, columns, values);
      if (!found && required) return undefined;
      if (!found && canonicalJson(columns) !== canonicalJson(table.primaryKey))
        throw new Error("缺失的历史目标只能按主键引用");
      const address = (
        found ? table.primaryKey.map(column => sqlValue(found[column]!)) : values
      ).map((value, index) => {
        const column = table.columns.find(column => column.name === table.primaryKey[index]);
        if (column?.type.toUpperCase() !== "INTEGER" || value.kind !== "text") return value;
        if (!/^-?(0|[1-9][0-9]*)$/.test(value.value))
          throw new Error("整数历史目标要求规范十进制地址");
        return sqlValue(BigInt(value.value));
      });
      return bind(name, address, required).ref;
    };
    // 所有身份先就绪，后继分页不能因表顺序把尚未落盘的真实目标当作失联历史。
    for (const table of profile.tables) {
      if (table.identity === "allocated" && !table.slotKey) continue;
      for (const row of sourceRows(table)) {
        const address = key(table, row);
        if (includes(table.name, address)) bind(table.name, address, true);
      }
    }
    const stamp = { clock: "0", actor: "seed", sequence: "0" };
    const lookup = {
      deletionOwners(): never {
        throw new Error("初次复制快照不能包含删除事件");
      },
      binding: (name: string, address: readonly SqlValue[]) => identities.binding(name, address),
      current(ref: RowReference): LogicalRow | undefined {
        const binding = identities.byReference(ref);
        return binding && includes(ref.table, binding.local)
          ? { ref, deleted: false, lifecycle: stamp, lifecycleEvent: checkpoint, fields: {} }
          : undefined;
      },
    };
    let written = 0;
    progress?.({ stage: "building", completed: 0, total: selectedRows });
    for (const table of profile.tables) {
      const sql = reader(table);
      const start = written;
      const report = () =>
        progress?.({
          stage: "building",
          table: table.name,
          completed: written,
          total: selectedRows,
          rowsCompleted: written - start,
          rowsTotal: counts.get(table.name),
        });
      if (counts.get(table.name)) report();
      let page: CapturedRow[] = [],
        bytes = 0;
      const flush = () => {
        if (!page.length) return;
        const normalized = bootstrapPage(
          driver,
          profile,
          page,
          checkpoint,
          codecs,
          lookup,
          readTarget
        );
        persistBindings(db, normalized.bindings, profile);
        append(normalized.rows);
        written += normalized.rows.length;
        report();
        page = [];
        bytes = 0;
      };
      for (const raw of sourceRows(table)) {
        const address = key(table, raw);
        if (!includes(table.name, address)) continue;
        const values = sql.decode(raw);
        const size = values.reduce<number>(
          (size, value) =>
            size +
            (typeof value === "string"
              ? value.length * 2
              : isReplicaBytes(value)
                ? value.byteLength
                : 8),
          0
        );
        if (page.length && (page.length >= 128 || bytes + size > 1024 * 1024)) flush();
        page.push({
          table: table.name,
          operation: "insert",
          indirect: false,
          primaryKey: table.columns.map(column => column.primaryKey > 0),
          oldValues: table.columns.map(() => undefined),
          newValues: values,
        });
        bytes += size;
      }
      flush();
    }
    if (written !== selectedRows) throw new Error("首次基线分页未完整接纳原事实");
  } finally {
    db.exec(`DROP TABLE temp.${selection}`);
  }
}
