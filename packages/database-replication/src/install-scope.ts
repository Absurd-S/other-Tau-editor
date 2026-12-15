import type Database from "better-sqlite3";

const scopeChanges = new WeakMap<Database.Database, bigint>();
// 原生回放切换触发器时，SQLite 会遍历连接上的全部语句。只复用语句，每批仍重新读取开关。
const scopeQueries = new WeakMap<
  Database.Database,
  {
    exists: Database.Statement;
    active?: Database.Statement;
    update?: Database.Statement;
  }
>();

/** 临时安装开关不属于持久资料变更，其余直接写入和触发器效果仍计入。 */
export function replicaDataChanges(db: Database.Database): bigint {
  return (
    (db.prepare("SELECT total_changes()").safeIntegers(true).pluck().get() as bigint) -
    (scopeChanges.get(db) ?? 0n)
  );
}

/** 安装事实或读取投影不重放来源业务副作用，作用域与原事务共同回滚。 */
export function withReplicaInstallScope(
  db: Database.Database,
  body: () => void,
  options: { required?: boolean } = {}
): void {
  let queries = scopeQueries.get(db);
  if (!queries) {
    queries = {
      exists: db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_install_context'"
      ),
    };
    scopeQueries.set(db, queries);
  }
  if (!queries.exists.get()) {
    if (options.required) throw new Error("复制安装作用域缺失，原数据保留");
    body();
    return;
  }
  queries.active ??= db
    .prepare("SELECT active FROM replica_install_context WHERE id='main'")
    .pluck();
  const active = queries.active.get();
  if (!db.inTransaction || (active !== 0n && active !== 0))
    throw new Error("复制安装作用域无效，原输入保留");
  const update = (queries.update ??= db.prepare(
    "UPDATE replica_install_context SET active=? WHERE id='main'"
  ));
  const setActive = (value: number) => {
    const result = update.run(value);
    scopeChanges.set(db, (scopeChanges.get(db) ?? 0n) + BigInt(result.changes));
  };
  setActive(1);
  try {
    const result: unknown = body();
    if (result && typeof result === "object" && typeof Reflect.get(result, "then") === "function")
      throw new Error("复制安装作用域不能等待异步工作");
  } finally {
    setActive(0);
  }
}
