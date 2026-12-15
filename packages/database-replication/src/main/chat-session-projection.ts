import type { ReplicaProjectorFactory } from "../projections";

/** 文件名是本机投影；原目录已有名称保留，跨端新会话使用稳定且安全的名称。 */
export const chatSessionReplicaProjection: ReplicaProjectorFactory = (db, profile) => {
  const table = profile.tables.find(table => table.name === "chat_session");
  const key = table?.columns.findIndex(column => column.name === "id") ?? -1;
  const file = table?.columns.findIndex(column => column.name === "session_file") ?? -1;
  if (key < 0 || file < 0) throw new Error("会话目录缺少本机文件投影列");
  const missing = db.prepare("SELECT 1 FROM chat_session WHERE id=? AND session_file=''");
  const update = db.prepare(
    "UPDATE chat_session SET session_file=? WHERE id=? AND session_file=''"
  );
  return {
    localInputs: [],
    tables: ["chat_session"],
    apply(changes) {
      const ids = new Set<string>();
      if (!changes) {
        for (const id of db
          .prepare("SELECT id FROM chat_session WHERE session_file=''")
          .pluck()
          .iterate() as Iterable<string>)
          ids.add(id);
      } else {
        for (const change of changes) {
          if (change.table !== "chat_session" || change.operation === "delete") continue;
          if (change.operation === "update" && change.newValues[file] === undefined) continue;
          const id = change.newValues[key] ?? change.oldValues[key];
          if (typeof id !== "string") throw new Error("会话身份无效");
          if (missing.get(id)) ids.add(id);
        }
      }
      for (const id of ids) {
        if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("会话身份不能用作本机文件名，原材料保留");
        update.run(`${id}.jsonl`, id);
      }
      return ids.size ? ["chat_session"] : [];
    },
  };
};
