import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sessionFileDigest, sessionFileWitness } from "./session-projection";
import type { SessionRecordRow } from "./session-job";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const valid = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const limit = 8192;

// 两次核验各自独立。已保全本机原件不代表远端记录已经投影到文件。
export class SessionReceipts {
  private readonly file: string;
  private readonly entries = new Map<string, string>();
  private readonly files = new Map<string, { witness: string; hash: string }>();
  private dirty = false;
  private checked = 0;
  private reused = 0;

  constructor(
    directory: string,
    private readonly binding: string
  ) {
    this.file = join(
      directory,
      "replica-verification",
      digest(["sessions", binding]) + ".sessions"
    );
    try {
      if (statSync(this.file).size > limit * 150) return;
      const saved: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(saved) || saved.length !== 2) return;
      const [pairs, checksum] = saved;
      if (!Array.isArray(pairs) || pairs.length > limit || digest([binding, pairs]) !== checksum)
        return;
      for (const pair of pairs)
        if (Array.isArray(pair) && pair.length === 2 && valid(pair[0]) && valid(pair[1]))
          this.entries.set(pair[0], pair[1]);
    } catch {
      // 可丢弃的本机摘要缺失或损坏，按原流程核验。
    }
  }

  static open(directory: string, db: Database.Database, actor: string, profile: string) {
    if (db.memory || !db.name || !directory) return;
    const generation = db
      .prepare("SELECT value FROM schema_meta WHERE key='local_generation'")
      .pluck()
      .get();
    const identity = db.prepare("SELECT source_id,epoch FROM replica_state WHERE id='main'").get();
    if (!generation || !identity) return;
    return new SessionReceipts(
      directory,
      digest([1, db.name, generation, identity, actor, profile])
    );
  }

  async inspect(
    db: Database.Database,
    phase: "capture" | "receive",
    id: string,
    path: string,
    witness: string,
    context: string,
    check: () => void
  ) {
    if (witness === "missing") return;
    const known = this.files.get(path);
    let hash = known?.witness === witness ? known.hash : undefined;
    if (!hash) {
      hash = await sessionFileDigest(path, witness).catch(() => undefined);
      if (!hash) return;
      if (this.files.size < limit) this.files.set(path, { witness, hash });
    }
    check();
    if (sessionFileWitness(path) !== witness) return;
    const records = recordDigest(db, id);
    if (!records) return;
    const key = digest([phase === "capture" ? "capture-v2" : phase, id]);
    const value = digest([this.binding, key, path, witness, hash, context, records.full]);
    this.checked++;
    const hit = this.entries.get(key) === value;
    if (hit) this.reused++;
    const observed = createHash("sha256");
    return {
      hit,
      observe(rows: SessionRecordRow[]) {
        for (const { id, material } of rows) {
          append(observed, id);
          append(observed, material);
        }
      },
      accept: (result: { complete: boolean; recheck?: boolean }) => {
        if (!result?.complete) return;
        // 取回长消息会更新本机附件状态。只认工作线程实际收到的记录和仍然一致的清单。
        if (observed.digest("hex") !== records.rows) return;
        if (result.recheck && recordDigest(db, id)?.full !== records.full) return;
        this.entries.delete(key);
        this.entries.set(key, value);
        if (this.entries.size > limit) {
          const oldest = this.entries.keys().next().value;
          if (oldest) this.entries.delete(oldest);
        }
        this.dirty = true;
      },
    };
  }

  flush() {
    const stats = { checkedScopes: this.checked, scopeCount: this.reused };
    this.checked = this.reused = 0;
    this.files.clear();
    if (!this.dirty) return stats;
    const pending = this.file + "." + randomUUID() + ".tmp";
    try {
      const pairs = [...this.entries];
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(pending, JSON.stringify([pairs, digest([this.binding, pairs])]), {
        flag: "wx",
        mode: 0o600,
      });
      renameSync(pending, this.file);
      this.dirty = false;
    } catch {
      try {
        rmSync(pending, { force: true });
      } catch {
        // 缓存目录不可用不应阻止同步。
      }
    }
    return stats;
  }
}

function append(hash: ReturnType<typeof createHash>, bytes: string | Buffer) {
  hash.update(String(Buffer.byteLength(bytes)) + ":").update(bytes);
}

// 记录数相同也可能被另一连接替换。哈希绑定原始字节及所有资源清单，不能由计数代替。
function recordDigest(db: Database.Database, id: string) {
  const hash = createHash("sha256");
  const rows = db
    .prepare(
      "SELECT CAST(id AS BLOB), CAST(material AS BLOB) FROM chat_session_records WHERE session_id=? ORDER BY id"
    )
    .raw();
  let size = 0;
  for (const row of rows.iterate(id) as Iterable<Buffer[]>) {
    for (const bytes of row) {
      size += bytes.length;
      if (size > 8 * 1024 * 1024) return;
      append(hash, bytes);
    }
  }
  if (!size) return;
  const material = hash.copy().digest("hex");
  const dependencies = db
    .prepare(`
    WITH refs(id) AS (
      SELECT substr(json_extract(material,'$.line.blob'),14) FROM chat_session_records
        WHERE session_id=@session AND json_extract(material,'$.line.blob') IS NOT NULL
      UNION
      SELECT substr(asset.value,14) FROM chat_session_records r, json_each(r.material,'$.assets') asset
        WHERE r.session_id=@session
    )
    SELECT CAST(b.manifest AS BLOB) FROM refs LEFT JOIN resource_blobs b ON b.id=refs.id ORDER BY refs.id
  `)
    .pluck();
  for (const manifest of dependencies.iterate({ session: id }) as Iterable<Buffer | null>) {
    if (!manifest) return;
    append(hash, manifest);
  }
  return { rows: material, full: hash.digest("hex") };
}
