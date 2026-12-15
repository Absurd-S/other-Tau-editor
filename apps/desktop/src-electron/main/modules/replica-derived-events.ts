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

function tableUpdate(table: string, updates: unknown) {
  if (!Array.isArray(updates)) return;
  const matches = updates.filter(row => row?.table === table);
  if (matches.length !== 1) return;
  const [row] = matches;
  if (
    !Array.isArray(row.ids) ||
    !row.ids.length ||
    row.ids.length > 128 ||
    !row.ids.every((id: unknown) => Number.isSafeInteger(id) && Number(id) > 0) ||
    !Array.isArray(row.columns) ||
    !row.columns.length ||
    !row.columns.every((column: unknown) => typeof column === "string")
  )
    return;
  return row as import("@tau/database-replication/store").ReplicaTableUpdate;
}

export function replicaAccessOnly(table: string, updates: unknown) {
  if (table !== "project" && table !== "database_item" && table !== "vibe_learning_project")
    return false;
  const row = tableUpdate(table, updates);
  return (
    row?.key === "id" &&
    row.columns.every(name => name === "last_open_time" || name === "last_open_item_id")
  );
}

function contentKey(table: string) {
  if (table === "contents") return "id";
  if (table === "content_document_states" || table === "content_documents") return "content_id";
}

/** 只有合并窗口内每次提交都有完整、同种地址时才定向刷新。 */
export function onReplicaTablesChanged(
  sourceTables: readonly string[],
  changed: (
    databaseName: string,
    tables: ReadonlySet<string>,
    ids?: ReadonlySet<number>,
    documents?: ReadonlySet<string>
  ) => void | Promise<void>,
  debounceMs = 200,
  keyFor: ((table: string) => string | undefined) | string = contentKey,
  fileOwners?: (name: string, blobId: string) => readonly number[] | undefined
): () => void {
  const sources = new Set(sourceTables);
  const pending = new Map<
    string,
    {
      tables: Set<string>;
      ids?: Set<number>;
      documents?: Set<string>;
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
    const { tables, ids, documents } = entry;
    entry.tables = new Set();
    entry.ids = new Set();
    entry.documents = new Set();
    try {
      await changed(name, tables, ids, documents);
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
  const stop = onDatabaseChangeBroadcast((channel, name, notice, localBlobId) => {
    if (
      closed ||
      channel !== "database:replica-committed" ||
      notice?.origin === "local" ||
      !Array.isArray(notice?.tables)
    )
      return;
    const tables = notice.tables.filter(
      (table): table is string =>
        typeof table === "string" &&
        sources.has(table) &&
        (notice.reset === true || !replicaAccessOnly(table, notice.updates))
    );
    if (!tables.length) return;
    let entry = pending.get(name);
    if (!entry) {
      entry = {
        tables: new Set(),
        ids: new Set(),
        documents: new Set(),
        running: false,
        since: Date.now(),
      };
      pending.set(name, entry);
    }
    if (typeof keyFor === "string" && entry.documents) {
      const groups = notice.documentKeys;
      const keys = groups && typeof groups === "object" && Reflect.get(groups, keyFor);
      if (
        notice.reset ||
        !Array.isArray(keys) ||
        !keys.length ||
        keys.length > 128 ||
        !keys.every(key => typeof key === "string" && /^[0-9a-f]{16}$/.test(key))
      )
        entry.documents = undefined;
      else {
        for (const key of keys) entry.documents.add(key);
        if (entry.documents.size > 128) entry.documents = undefined;
      }
    } else entry.documents = undefined;
    for (const table of tables) {
      entry.tables.add(table);
      if (!entry.ids) continue;
      if (fileOwners && table === "resource_local_files" && !notice.reset && localBlobId) {
        const owners = fileOwners(name, localBlobId);
        if (owners) {
          for (const id of owners) entry.ids.add(id);
          if (entry.ids.size > 128 || owners.length > 128) entry.ids = undefined;
          continue;
        }
      }
      const row = tableUpdate(table, notice.updates);
      const key = typeof keyFor === "function" ? keyFor(table) : undefined;
      if (!key || !row || row.key !== key || notice.reset === true) {
        entry.ids = undefined;
        continue;
      }
      for (const id of row.ids) entry.ids.add(id);
      if (entry.ids.size > 128) entry.ids = undefined;
    }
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
