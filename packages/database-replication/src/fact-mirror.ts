import { isReplicaBytes, Buffer } from "./bytes";
import type { ReplicationProfile, ReplicationTable } from "@tau/db-schema/replication";
import type { ReplicaDriver, NativeScalar, CapturedRow } from "./driver";
import { quoteIdentifier } from "./catalog";

/** 只缓存事实表；复制元数据和历史版本不进入每轮规划的 SQLite 快照。 */
export function createFactMirror(
  source: ReplicaDriver,
  profile: ReplicationProfile,
  local?: (table: ReplicationTable, values: readonly NativeScalar[]) => boolean
): ReplicaDriver {
  const mirror = source.fork();
  try {
    for (const table of profile.tables) mirror.db.exec(table.sql);
    for (const table of profile.tables)
      for (const index of table.indexes) mirror.db.exec(index.sql);
    mirror.db.transaction(() => {
      mirror.db.pragma("defer_foreign_keys=ON");
      for (const table of profile.tables) {
        const columns = table.columns.map(column => quoteIdentifier(column.name)).join(",");
        const write = mirror.db.prepare(
          `INSERT INTO ${quoteIdentifier(table.name)}(${columns}) VALUES(${table.columns.map(() => "?").join(",")})`
        );
        const rows = source.db
          .prepare(`SELECT ${columns} FROM ${quoteIdentifier(table.name)}`)
          .raw()
          .iterate() as Iterable<NativeScalar[]>;
        for (const values of rows) {
          if (local?.(table, values)) continue;
          write.run(...values.map(value => (isReplicaBytes(value) ? Buffer.from(value) : value)));
        }
      }
      syncFactSequences(source, mirror, profile);
    })();
    return mirror;
  } catch (error) {
    mirror.close();
    throw error;
  }
}

export function syncFactSequences(
  source: ReplicaDriver,
  mirror: ReplicaDriver,
  profile: ReplicationProfile
): void {
  if (!mirror.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get()) return;
  const facts = new Set(profile.tables.flatMap(table => [table.name, table.allocator]));
  const sequences = source.db.prepare("SELECT name,seq FROM sqlite_sequence").all() as {
    name: string;
    seq: bigint;
  }[];
  const wanted = sequences.filter(sequence => facts.has(sequence.name));
  const current = mirror.db
    .prepare("SELECT name,seq FROM sqlite_sequence")
    .all() as typeof sequences;
  if (
    current.length === wanted.length &&
    current.every((row, i) => row.name === wanted[i]?.name && row.seq === wanted[i]?.seq)
  )
    return;
  mirror.db.exec("DELETE FROM sqlite_sequence");
  const insert = mirror.db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)");
  for (const sequence of wanted) insert.run(sequence.name, sequence.seq);
}

export function syncFactProjections(
  mirror: ReplicaDriver,
  profile: ReplicationProfile,
  changes: readonly CapturedRow[]
): void {
  const bind = (value: NativeScalar | undefined) => {
    if (value === undefined) throw new Error("投影观察更新缺少准确列值");
    return isReplicaBytes(value) ? Buffer.from(value) : value;
  };
  for (const row of changes) {
    const table = profile.tables.find(table => table.name === row.table);
    if (!table || row.operation !== "update") throw new Error("投影观察更新超出事实镜像范围");
    const columns = table.columns.flatMap((column, index) =>
      !row.primaryKey[index] && row.newValues[index] !== undefined ? [{ column, index }] : []
    );
    if (!columns.length) continue;
    const keys = table.primaryKey.map(column => {
      const index = table.columns.findIndex(item => item.name === column);
      return row.newValues[index] === undefined ? row.oldValues[index] : row.newValues[index];
    });
    if (keys.some(value => value === undefined)) throw new Error("投影观察更新缺少准确主键");
    const result = mirror.db
      .prepare(
        `UPDATE ${quoteIdentifier(table.name)} SET ${columns.map(({ column }) => `${quoteIdentifier(column.name)}=?`).join(",")} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
      )
      .run(...columns.map(({ index }) => bind(row.newValues[index])), ...keys.map(bind));
    if (Number(result.changes) !== 1) throw new Error("投影观察更新未命中事实镜像原行");
  }
}
