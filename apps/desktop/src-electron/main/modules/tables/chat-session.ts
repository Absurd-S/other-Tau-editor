import { replicaDatabaseBatch, replicaDatabaseProfile } from "../database-replication/managed";
/**
 * pi 会话目录表：会话内容的事实源是 pi JSONL，本表只存列表与管理要用的轻量元数据，
 * **不存消息载荷**，所以列表查询是常数级的，不会把整库消息拉进内存。
 * id 即 pi 会话 id；scope + domain_ref 区分五个聊天场景与所属对象。
 *
 * 一行 = 一个对话 = 一个会话文件；分支在文件内部的会话树上。
 */
import Database from "better-sqlite3";
import { rmSync } from "node:fs";
import { basename } from "node:path";
import { emitMemorySourceChanged } from "../assistant-memory/activity";
import { chatSessionDirOfDb, resolveSessionFile } from "../pi-session-paths";
import type {
  ChatSessionInsert,
  ChatSessionListFilter,
  ChatSessionPatch,
  ChatSessionRow,
} from "@/types/chat-session";
import { canonicalJson, sqlValue } from "@tau/db-schema/replication";
import { prepareReplicaMediaSessionRemoval } from "../content-runtime/file-source-input";
import { chatSessionOwnerTables } from "@tau/db-schema/schema/main/20_content.replication";
import { asynchronousDatabaseCommand, singleQueryCommand } from "../database-command";
import type { NativeScalar } from "../database-replication/driver";

type DeletedSession = Pick<ChatSessionRow, "id" | "scope" | "sessionFile">;

interface RawRow {
  id: string;
  scope: string;
  domain_ref: string | null;
  session_file: string;
  cwd: string;
  title: string;
  title_dirty: number;
  group_id: number | null;
  order_num: number | null;
  archived: number;
  source: string;
  message_count: number;
  create_time: number;
  update_time: number;
}

const COLUMN_BY_FIELD: Record<keyof ChatSessionPatch, string> = {
  scope: "scope",
  domainRef: "domain_ref",
  sessionFile: "session_file",
  cwd: "cwd",
  title: "title",
  titleDirty: "title_dirty",
  groupId: "group_id",
  orderNum: "order_num",
  archived: "archived",
  source: "source",
  messageCount: "message_count",
  updateTime: "update_time",
};

type DeletedListener = (database: string, ids: string[]) => void;
const deletedListeners = new Set<DeletedListener>();

/** 对话被删后通知依附它的本机记录（子 Agent 编排等）一起清理；database 不含 .db 后缀 */
export const onChatSessionsDeleted = (listener: DeletedListener) => {
  deletedListeners.add(listener);
  return () => {
    deletedListeners.delete(listener);
  };
};

const toSqlValue = (field: keyof ChatSessionPatch, value: unknown): unknown =>
  field === "titleDirty" || field === "archived" ? (value ? 1 : 0) : (value ?? null);

export default class ChatSessionTable {
  static getListenEvents() {
    return {
      "chat-session:create": this.create.bind(this),
      "chat-session:update": this.update.bind(this),
      "chat-session:delete": asynchronousDatabaseCommand(this.remove.bind(this)),
      "chat-session:get": singleQueryCommand(this.getById.bind(this)),
      "chat-session:list": singleQueryCommand(this.list.bind(this)),
      "chat-session:pin": this.pin.bind(this),
      "chat-session:unpin": this.unpin.bind(this),
    };
  }

  static parse(row: RawRow): ChatSessionRow {
    return {
      id: row.id,
      scope: row.scope,
      domainRef: row.domain_ref,
      sessionFile: row.session_file,
      cwd: row.cwd,
      title: row.title,
      titleDirty: Boolean(row.title_dirty),
      groupId: row.group_id,
      orderNum: row.order_num,
      archived: Boolean(row.archived),
      source: row.source === "browser" || row.source === "mobile" ? row.source : "desktop",
      messageCount: row.message_count,
      createTime: row.create_time,
      updateTime: row.update_time,
    };
  }

  static create(db: Database.Database, input: ChatSessionInsert): ChatSessionRow {
    const created = db.transaction(() => {
      this.assertMediaOwner(db, input.scope, input.domainRef ?? null);
      const now = Date.now();
      db.prepare(
        `INSERT INTO chat_session
         (id, scope, domain_ref, session_file, cwd, title, title_dirty, group_id, order_num,
          archived, source, message_count, create_time, update_time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.id,
        input.scope,
        input.domainRef ?? null,
        input.sessionFile,
        input.cwd ?? "",
        input.title ?? "",
        input.titleDirty ? 1 : 0,
        input.groupId ?? null,
        input.orderNum ?? null,
        input.archived ? 1 : 0,
        input.source ?? "desktop",
        input.messageCount ?? 0,
        input.createTime ?? now,
        input.updateTime ?? input.createTime ?? now
      );
      return this.getById(db, input.id) as ChatSessionRow;
    })();
    if (input.scope === "main-chat")
      emitMemorySourceChanged(basename(db.name), { kind: "chat", id: input.id });
    return created;
  }

  static assertMediaOwner(db: Database.Database, scope: string, domainRef: string | null) {
    const table = chatSessionOwnerTables[scope as keyof typeof chatSessionOwnerTables];
    if (
      table &&
      !db
        .prepare(
          `SELECT 1 FROM ${table} WHERE ${scope === "content-chat" ? "'content:'||" : ""}CAST(id AS TEXT)=?`
        )
        .get(domainRef)
    )
      throw new Error("对话拥有者已删除或不存在，原会话输入保留");
  }

  /** 部分更新：只写传入的字段（标题、分组、置顶、归档、消息数各自独立更新） */
  static update(db: Database.Database, id: string, patch: ChatSessionPatch): ChatSessionRow | null {
    return db.transaction(() => {
      if (patch.scope !== undefined || patch.domainRef !== undefined) {
        const row = this.getById(db, id);
        if (!row) return null;
        this.assertMediaOwner(
          db,
          patch.scope ?? row.scope,
          patch.domainRef === undefined ? row.domainRef : patch.domainRef
        );
      }
      const assignments: string[] = [];
      const params: unknown[] = [];
      for (const [field, column] of Object.entries(COLUMN_BY_FIELD) as Array<
        [keyof ChatSessionPatch, string]
      >) {
        if (patch[field] === undefined) continue;
        assignments.push(`${column} = ?`);
        params.push(toSqlValue(field, patch[field]));
      }
      if (patch.updateTime === undefined) {
        assignments.push("update_time = ?");
        params.push(Date.now());
      }
      if (assignments.length === 0) return this.getById(db, id);
      db.prepare(`UPDATE chat_session SET ${assignments.join(", ")} WHERE id = ?`).run(
        ...params,
        id
      );
      return this.getById(db, id);
    })();
  }

  static getById(db: Database.Database, id: string): ChatSessionRow | null {
    const row = db.prepare("SELECT * FROM chat_session WHERE id = ?").get(id) as RawRow | undefined;
    return row ? this.parse(row) : null;
  }

  static getByFile(db: Database.Database, file: string): ChatSessionRow | null {
    const row = db.prepare("SELECT * FROM chat_session WHERE session_file = ?").get(file) as
      | RawRow
      | undefined;
    return row ? this.parse(row) : null;
  }

  /** 按场景列出会话：置顶（order_num 非空）在前、其余按最近更新降序——与旧列表语义一致 */
  static list(db: Database.Database, filter?: ChatSessionListFilter): ChatSessionRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.scope) {
      where.push("scope = ?");
      params.push(filter.scope);
    }
    if (filter?.domainRef !== undefined) {
      if (filter.domainRef === null) {
        where.push("domain_ref IS NULL");
      } else {
        where.push("domain_ref = ?");
        params.push(filter.domainRef);
      }
    }
    if (!filter?.includeArchived) where.push("archived = 0");
    const rows = db
      .prepare(
        `SELECT * FROM chat_session
         ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY CASE WHEN order_num IS NULL THEN 1 ELSE 0 END, order_num ASC, update_time DESC
         ${filter?.limit ? "LIMIT ?" : ""}`
      )
      .all(...params, ...(filter?.limit ? [filter.limit] : [])) as RawRow[];
    return rows.map(row => this.parse(row));
  }

  /** 置顶：同组内取最大 order_num + 1（沿用旧表语义，order_num 兼任置顶标记与排序） */
  static pin(db: Database.Database, id: string): ChatSessionRow | null {
    const target = this.getById(db, id);
    if (!target) return null;
    const row = db
      .prepare(
        `SELECT MAX(order_num) AS maxOrder FROM chat_session
         WHERE order_num IS NOT NULL AND scope = ?
           AND ${target.domainRef === null ? "domain_ref IS NULL" : "domain_ref = ?"}`
      )
      .get(...(target.domainRef === null ? [target.scope] : [target.scope, target.domainRef])) as {
      maxOrder: number | null;
    };
    return this.update(db, id, { orderNum: (row?.maxOrder ?? 0) + 1 });
  }

  static unpin(db: Database.Database, id: string): ChatSessionRow | null {
    return this.update(db, id, { orderNum: null });
  }

  /** PDF 对话先保全文件、提交后清理；其他场景仍由调用方先释放宿主。 */
  static async remove(db: Database.Database, id: string): Promise<void> {
    if (db.inTransaction) throw new Error("会话删除准备不能持有业务事务");
    const row = this.getById(db, id);
    if (row && (replicaDatabaseProfile(db) || row.scope === "pdf-chat")) {
      await this.removePreparedMediaRows(
        db,
        () =>
          db.prepare("SELECT * FROM chat_session WHERE id=?").safeIntegers(true).all(id) as Record<
            string,
            NativeScalar
          >[],
        () => undefined
      );
    } else if (row) this.deleteRows(db, [row]);
  }

  /** 所属对象被删（PDF 等）：该对象下的全部对话连文件一起删 */
  static removeByDomain(db: Database.Database, scope: string, domainRef: string): string[] {
    const rows = (
      db
        .prepare("SELECT * FROM chat_session WHERE scope = ? AND domain_ref = ?")
        .all(scope, domainRef) as RawRow[]
    ).map(row => this.parse(row));
    this.deleteCatalogRows(db, rows);
    // 旧同步删除调用仍在业务事务内，保留会话原文件供共同捕获管道读取末尾记录。
    const preserve =
      !!replicaDatabaseProfile(db) && ["audio-note-chat", "video-note-chat"].includes(scope);
    this.cleanupDeletedRows(db, rows, !preserve);
    return rows.map(row => row.id);
  }

  static async removeDomainWithOwner<T>(
    db: Database.Database,
    scope: "pdf-chat" | "audio-note-chat" | "video-note-chat" | "vibe-learning-chat",
    domainRef: string,
    removeOwner: () => T
  ): Promise<T> {
    return this.removeDomainsWithOwner(db, [{ scope, domainRef }], removeOwner);
  }

  static async removeDomainsWithOwner<T>(
    db: Database.Database,
    domains: readonly {
      scope: "pdf-chat" | "audio-note-chat" | "video-note-chat" | "vibe-learning-chat";
      domainRef: string;
    }[],
    removeOwner: () => T
  ): Promise<T> {
    const read = () =>
      db
        .prepare(
          "SELECT * FROM chat_session WHERE (scope,domain_ref) IN (SELECT json_extract(value,'$.scope'),json_extract(value,'$.domainRef') FROM json_each(?)) ORDER BY id"
        )
        .safeIntegers(true)
        .all(canonicalJson(domains)) as Record<string, NativeScalar>[];
    return this.removePreparedMediaRows(db, read, removeOwner);
  }

  private static async removePreparedMediaRows<T>(
    db: Database.Database,
    read: () => Record<string, NativeScalar>[],
    removeOwner: () => T
  ): Promise<T> {
    if (db.inTransaction) throw new Error("会话删除准备不能持有业务事务");
    const initial = read();
    if (
      initial.some(
        row =>
          ![
            "main-chat",
            "content-chat",
            "vibe-learning-chat",
            "pdf-chat",
            "audio-note-chat",
            "video-note-chat",
          ].includes(String(row.scope)) ||
          typeof row.id !== "string" ||
          typeof row.session_file !== "string"
      )
    )
      throw new Error("会话身份或文件名不是文本，原资料保留");
    const directory = chatSessionDirOfDb(db);
    const files = directory
      ? initial.map(row => resolveSessionFile(directory, String(row.session_file)))
      : [];
    const release = files.length
      ? await (await import("../pi-session-host")).default.prepareFileRemoval(files)
      : () => undefined;
    try {
      const fingerprint = (rows: Record<string, NativeScalar>[]) =>
        canonicalJson(
          rows.map(row => Object.entries(row).map(([key, value]) => [key, sqlValue(value)]))
        );
      const before = fingerprint(initial);
      const check = () => {
        if (!db.open || fingerprint(read()) !== before)
          throw new Error("删除准备期间会话目录已变化，原文件保留");
      };
      check();
      await prepareReplicaMediaSessionRemoval(
        db,
        initial.map(row => String(row.id)),
        check
      );
      const rows = initial.map(row => ({
        id: row.id as string,
        scope: row.scope as string,
        sessionFile: row.session_file as string,
      }));
      const result = db.transaction(() => {
        check();
        this.deleteCatalogRows(db, rows);
        return removeOwner();
      })();
      this.cleanupDeletedRows(db, rows);
      return result;
    } finally {
      release();
    }
  }

  /** 分组被删：对话移到未分组 */
  static clearGroup(db: Database.Database, groupId: number): void {
    db.prepare("UPDATE chat_session SET group_id = NULL WHERE group_id = ?").run(groupId);
  }

  /**
   * 幂等原地归并旧阅读页分桶（pdf-chat / video-note-chat / audio-note-chat）至 main-chat：
   * 保留原有 JSONL 文件不动，将文档归属写入 entity_lineage(discussed_in) 后改写 scope。
   */
  static async mergeLegacyReadingScopes(
    db: Database.Database,
    check: () => void = () => undefined
  ): Promise<number> {
    const scopeKindMap: Record<string, "pdf" | "video-note" | "audio-note"> = {
      "pdf-chat": "pdf",
      "video-note-chat": "video-note",
      "audio-note-chat": "audio-note",
    };
    const scopes = Object.keys(scopeKindMap);
    const legacy = db.prepare(
      `SELECT id, scope, domain_ref FROM chat_session WHERE scope IN (${scopes.map(() => "?").join(",")})`
    );
    const size = db
      .prepare(
        `SELECT count(*) FROM (SELECT 1 FROM chat_session WHERE scope IN (${scopes.map(() => "?").join(",")}) LIMIT 64)`
      )
      .pluck()
      .get(...scopes) as number;
    if (!size) return 0;
    const now = Date.now();
    return replicaDatabaseBatch(db, size, () => {
      check();
      for (const row of legacy.iterate(...scopes) as Iterable<{
        id: string;
        scope: string;
        domain_ref: string | null;
      }>) {
        if (
          !row.domain_ref ||
          !/^[1-9]\d*$/.test(row.domain_ref) ||
          !Number.isSafeInteger(Number(row.domain_ref))
        ) {
          throw new Error(
            `旧阅读对话归属无效，未执行归并，请修复后重试（会话 ${row.id}，作用域 ${row.scope}）`
          );
        }
      }
      const insertLineage = db.prepare(
        `INSERT OR IGNORE INTO entity_lineage
          (src_kind, src_id, src_anchor, dst_kind, dst_id, relation, create_time)
         SELECT ?,domain_ref,NULL,'chat-session',id,'discussed_in',? FROM chat_session WHERE scope=?`
      );
      const updateScope = db.prepare(
        "UPDATE chat_session SET scope='main-chat',domain_ref=NULL WHERE scope=?"
      );
      let merged = 0;
      for (const [scope, kind] of Object.entries(scopeKindMap)) {
        insertLineage.run(kind, now, scope);
        merged += updateScope.run(scope).changes;
      }
      return merged;
    });
  }

  private static deleteRows(db: Database.Database, rows: ChatSessionRow[]): void {
    if (rows.length === 0) return;
    this.deleteCatalogRows(db, rows);
    this.cleanupDeletedRows(db, rows);
  }

  private static deleteCatalogRows(db: Database.Database, rows: readonly DeletedSession[]): void {
    const remove = db.prepare("DELETE FROM chat_session WHERE id = ?");
    for (const row of rows) {
      remove.run(row.id);
    }
  }

  private static cleanupDeletedRows(
    db: Database.Database,
    rows: readonly DeletedSession[],
    removeFiles = true
  ): void {
    if (!rows.length) return;
    for (const row of rows) {
      if (row.scope === "main-chat")
        emitMemorySourceChanged(basename(db.name), {
          kind: "chat",
          id: row.id,
        });
    }
    const database = basename(db.name).replace(/\.db$/, "");
    for (const listener of deletedListeners) {
      try {
        listener(
          database,
          rows.map(row => row.id)
        );
      } catch (error) {
        console.error("[chat-session] 删除后清理失败:", error);
      }
    }
    const sessionDir = chatSessionDirOfDb(db);
    if (!sessionDir || !removeFiles) return;
    for (const row of rows) {
      try {
        rmSync(resolveSessionFile(sessionDir, row.sessionFile), {
          force: true,
        });
      } catch (error) {
        console.error("[chat-session] 删除会话文件失败:", row.sessionFile, error);
      }
    }
  }
}
