// @vitest-environment node
import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { decodeHistoryPayload } from "../../history-payload";
import { it, expect } from "vitest";
import { realpathSync, mkdtempSync, copyFileSync, statSync, existsSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import Database from "better-sqlite3";
import { inspectSpace, optimizeSpace } from "../manual-space";

it.runIf(!!process.env.TAU_SPACE_PROBE_DIR)(
  "隔离副本手动优化后重开时历史、同步锚点、捕获和外键仍一致",
  async () => {
    const root = realpathSync(process.env.TAU_SPACE_PROBE_DIR!);
    if (dirname(root) !== "/private/tmp" || !basename(root).startsWith("tau-manual-review."))
      throw Error("isolated directory required");
    const path = join(mkdtempSync(join(root, "desktop-")), "test.db");
    const source = join(root, "db/main.db");
    if (existsSync(source + "-wal") && statSync(source + "-wal").size)
      throw Error("fixture must be checkpointed");
    copyFileSync(source, path);
    const db = new Database(path);
    const facts = (db: Database.Database) =>
      db
        .prepare(
          "SELECT (SELECT COUNT(*) FROM content_history_versions) AS versions,(SELECT COUNT(*) FROM replica_events) AS events,(SELECT COUNT(*) FROM replica_inbox) AS inbox,(SELECT COUNT(*) FROM replica_capture_batches) AS pending,(SELECT COUNT(*) FROM content_document_states) AS docs,(SELECT COUNT(*) FROM replica_capture_state WHERE schema_cookie=(SELECT schema_version FROM pragma_schema_version)) AS current"
        )
        .get();
    const original = facts(db);
    try {
      const initial = inspectSpace(db, "test", true);
      console.log("manual-inspect", initial.busy, initial.currentBytes, initial.reclaimableBytes);
      const result = await optimizeSpace(db, new Int32Array(new SharedArrayBuffer(4)), e => {
        if (!e.completed) console.log(e.stage);
      });
      console.log("manual-result", result);
      expect(result.kind).toBe("completed");
    } finally {
      db.close();
    }
    const reopened = new Database(path, { readonly: true });
    try {
      expect(facts(reopened)).toEqual(original);
      expect(reopened.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(reopened.pragma("foreign_key_check")).toEqual([]);
    } finally {
      reopened.close();
    }
  }
);

it("最后一次可停止阶段取消，原始历史字节和编码保持不变，重试解压后内容一致", async () => {
  const root = mkdtempSync(join(tmpdir(), "tau-space-stop-"));
  const path = join(root, "library.db");
  const db = new Database(path);
  const raw = Buffer.from("version".repeat(10000));
  try {
    db.exec(schema);
    db.exec(`INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);
    INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(1,1,1,'[]',0,1);
    INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(1,'article',4,'[]','body');`);
    db.prepare(
      `INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state) VALUES(json_array('article','v0'),'article',0,'v0',NULL,1,?,?)`
    ).run(JSON.stringify({ time: 1, kind: "baseline" }), raw);
    const history = () =>
      db.prepare("SELECT payload_codec,state FROM content_history_versions").get() as {
        payload_codec: string;
        state: Buffer;
      };
    const control = new Int32Array(new SharedArrayBuffer(4));
    const cancelled = await optimizeSpace(db, control, progress => {
      if (progress.stage === "verify-integrity") Atomics.store(control, 0, 1);
    });
    expect(cancelled).toMatchObject({
      reason: "user-stopped",
      receipt: { optimizationSucceededConfirmed: false },
    });
    expect(history()).toEqual({ payload_codec: "raw", state: raw });
    expect(existsSync(path + ".tau-space")).toBe(false);
    const done = await optimizeSpace(db, new Int32Array(new SharedArrayBuffer(4)), () => undefined);
    expect(done.kind).toBe("completed");
    const row = history();
    expect(row.state.length).toBeLessThan(raw.length);
    expect(decodeHistoryPayload(row.payload_codec, row.state)).toEqual(raw);
    const damaged = Buffer.from(row.state);
    damaged[8] ^= 0xff;
    db.prepare("UPDATE content_history_versions SET state=?").run(damaged);
    await expect(
      optimizeSpace(db, new Int32Array(new SharedArrayBuffer(4)), () => undefined)
    ).rejects.toThrow();
    expect(history().state).toEqual(damaged);
    expect(existsSync(path + ".tau-space")).toBe(false);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
