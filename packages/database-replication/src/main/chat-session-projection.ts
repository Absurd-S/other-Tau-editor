import type { ReplicaProjectorFactory } from "../projections";

/** 文件名是本机投影；原目录已有名称保留，跨端新会话使用稳定且安全的名称。 */
export const chatSessionReplicaProjection: ReplicaProjectorFactory = db => ({
  localInputs: [],
  tables: ["chat_session"],
  apply(changes) {
    if (changes?.every(change => change.table !== "chat_session")) return [];
    const rows = db.prepare("SELECT id FROM chat_session WHERE session_file=''").all() as {
      id: string;
    }[];
    const update = db.prepare(
      "UPDATE chat_session SET session_file=? WHERE id=? AND session_file=''"
    );
    for (const row of rows) {
      if (!/^[A-Za-z0-9_-]+$/.test(row.id))
        throw new Error("会话身份不能用作本机文件名，原材料保留");
      update.run(`${row.id}.jsonl`, row.id);
    }
    return rows.length ? ["chat_session"] : [];
  },
});
