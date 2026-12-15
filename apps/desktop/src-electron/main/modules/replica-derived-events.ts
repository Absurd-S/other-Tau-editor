import log from "electron-log";
import { onDatabaseChangeBroadcast } from "./database-notifications";

/** 全文与向量候选共同读取的实体、正文及材料来源。 */
export const MAIN_CONTENT_SOURCE_TABLES = [
  "cards",
  "articles",
  "project",
  "project_item",
  "contents",
  "content_documents",
  "content_document_states",
  "content_document_blocks",
  "content_document_node_blocks",
  "diary_entries",
  "diary_segments",
  "plugin_entities",
  "excerpt",
  "pdf_annotations",
  "pdfs",
  "web_clip",
  "web_link",
  "weread_notebook",
  "entity_lineage",
] as const;

/** 提交只登记脏表；跨提交合并且串行运行，执行期间的新提交会在结束后补追。 */
export function onReplicaTablesChanged(
  sourceTables: readonly string[],
  changed: (databaseName: string, tables: ReadonlySet<string>) => void | Promise<void>,
  debounceMs = 200
): () => void {
  const sources = new Set(sourceTables);
  const pending = new Map<
    string,
    {
      tables: Set<string>;
      timer?: ReturnType<typeof setTimeout>;
      running: boolean;
      since: number;
    }
  >();
  let closed = false;
  const run = async (name: string, entry: NonNullable<ReturnType<typeof pending.get>>) => {
    entry.timer = undefined;
    if (closed || entry.running || pending.get(name) !== entry) return;
    entry.running = true;
    const tables = entry.tables;
    entry.tables = new Set();
    try {
      await changed(name, tables);
    } catch (error) {
      log.warn(
        "[database-replication] 本机衍生更新失败",
        { databaseName: name, tables: [...tables] },
        error
      );
    } finally {
      entry.running = false;
      if (!closed && entry.tables.size) {
        entry.since = Date.now();
        entry.timer = setTimeout(() => void run(name, entry), debounceMs);
      } else pending.delete(name);
    }
  };
  const stop = onDatabaseChangeBroadcast((channel, name, notice) => {
    if (
      closed ||
      channel !== "database:replica-committed" ||
      notice?.origin === "local" ||
      !Array.isArray(notice?.tables)
    )
      return;
    const tables = notice.tables.filter(
      (table): table is string => typeof table === "string" && sources.has(table)
    );
    if (!tables.length) return;
    let entry = pending.get(name);
    if (!entry) {
      entry = { tables: new Set(), running: false, since: Date.now() };
      pending.set(name, entry);
    }
    for (const table of tables) entry.tables.add(table);
    if (entry.running) return;
    clearTimeout(entry.timer);
    const current = entry;
    entry.timer = setTimeout(
      () => void run(name, current),
      Math.max(0, Math.min(debounceMs, entry.since + 2000 - Date.now()))
    );
  });
  return () => {
    closed = true;
    stop();
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
  };
}
