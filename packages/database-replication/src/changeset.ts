import type { ReplicaChangesetRead, ReplicaDriver, StreamedCapturedRow } from "./driver";
import { isReplicaBytes, Buffer } from "./bytes";
import { createHash, randomUUID } from "./crypto";

export interface ReplicaChangesetSource {
  readonly byteLength: number;
  readonly sha256: string;
  read(offset: number, capacity: number): Uint8Array;
}

export interface ReplicaChangesetSpool {
  write(bytes: Uint8Array): void;
  seal(): ReplicaChangesetSource;
  close(): void;
}

export interface ReplicaDeltaSpool {
  readonly spool: ReplicaChangesetSpool;
  release(): Promise<void>;
}

/** 小变化复用内存回执；大变化由 SQLite 第二次流式导出，不在 Worker 拼接整份数据。 */
export async function readReplicaDelta(
  driver: ReplicaDriver,
  create?: () => Promise<ReplicaDeltaSpool>
): Promise<
  | { bytes: Buffer; changes?: undefined; release?: undefined }
  | { bytes?: undefined; changes: ReplicaChangesetSource; release: () => Promise<void> }
> {
  if (!create) return { bytes: driver.takeDelta() };
  const prefix: Uint8Array[] = [];
  let length = 0;
  driver.writeDelta(part => {
    length += part.length;
    if (length <= 512 * 1024) prefix.push(Buffer.from(part));
    else prefix.length = 0;
  });
  if (length <= 512 * 1024) return { bytes: Buffer.concat(prefix) };
  const staged = await create();
  try {
    driver.writeDelta(part => staged.spool.write(part));
    const changes = staged.spool.seal();
    if (changes.byteLength !== length)
      throw new Error("REPLICA_CHANGESET_DAMAGED: 导出期间变化长度不符");
    return { changes, release: staged.release };
  } catch (error) {
    await staged.release();
    throw error;
  }
}

/** 每次遍历都核对全部字节；有效前缀或遍历之间被替换的材料不能提交。 */
export function readVerifiedChanges<T>(
  source: ReplicaChangesetSource,
  body: (read: ReplicaChangesetRead) => T
): T {
  if (
    !Number.isSafeInteger(source.byteLength) ||
    source.byteLength <= 0 ||
    !/^[0-9a-f]{64}$/.test(source.sha256)
  )
    throw new Error("REPLICA_CHANGESET_INVALID: 变化流缺少完整字节见证");
  let offset = 0;
  const hash = createHash("sha256");
  const value = body(capacity => {
    const limit = Math.min(capacity, source.byteLength - offset);
    if (limit === 0) return new Uint8Array();
    const bytes = source.read(offset, limit);
    if (!isReplicaBytes(bytes) || bytes.length <= 0 || bytes.length > limit)
      throw new Error("REPLICA_CHANGESET_INVALID: 变化流缺失或超出读取范围");
    offset += bytes.length;
    hash.update(bytes);
    return bytes;
  });
  if (offset !== source.byteLength || hash.digest("hex") !== source.sha256)
    throw new Error("REPLICA_CHANGESET_DAMAGED: 变化流未完整读取或摘要不符");
  return value;
}

function rowDigest(row: StreamedCapturedRow): Buffer {
  const hash = createHash("sha256");
  const field = (type: string, bytes: string | Uint8Array) => {
    const encoded = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
    hash.update(`${type}:${encoded.length}:`).update(encoded);
  };
  field("table", row.table);
  field("operation", row.operation);
  field("keys", row.primaryKey.map(key => (key ? "1" : "0")).join(""));
  for (const side of ["oldValues", "newValues"] as const) {
    for (const [index, value] of row[side].entries()) {
      if (value === undefined) field("missing", "");
      else if (value === null) field("null", "");
      else if (typeof value === "bigint") field("integer", String(value));
      else if (typeof value === "number") {
        if (!Number.isFinite(value)) throw new Error("变化流SQLite实数必须有限");
        field("real", JSON.stringify(value));
      } else if (typeof value === "string") {
        const bytes = row.textBytes[side][index];
        if (!bytes) throw new Error("变化流缺少原始SQLite文本字节");
        field("text", bytes);
      } else field("blob", value);
    }
  }
  return Buffer.from(hash.digest("hex"), "hex");
}

/** 用临时摘要多重集核对实际SQL效果，不在内存保留全库行或依赖捕获顺序。 */
export function applyVerifiedChanges(
  driver: ReplicaDriver,
  source: ReplicaChangesetSource,
  tables: readonly string[],
  createSpool: () => ReplicaChangesetSpool,
  validate: (row: StreamedCapturedRow) => void
): void {
  if (!driver.db.inTransaction) throw new Error("变化流核验需要外层事务");
  const name = `replica_effects_${randomUUID().replaceAll("-", "")}`;
  driver.db.exec(
    `CREATE TEMP TABLE ${name}(digest BLOB PRIMARY KEY,count INTEGER NOT NULL) WITHOUT ROWID`
  );
  let effects: ReplicaChangesetSpool | undefined;
  let capturing = false;
  try {
    const insert = driver.db.prepare(
      `INSERT INTO temp.${name} VALUES(?,1) ON CONFLICT(digest) DO UPDATE SET count=count+1`
    );
    let count = 0;
    readVerifiedChanges(source, read =>
      driver.visitChanges(read, row => {
        validate(row);
        insert.run(rowDigest(row));
        count++;
      })
    );
    if (!count) throw new Error("REPLICA_CHANGESET_INVALID: 变化流没有事实");
    const output = createSpool();
    effects = output;
    driver.start(tables);
    capturing = true;
    readVerifiedChanges(source, read => driver.applyChanges(read));
    driver.writeChanges(bytes => output.write(bytes));
    const actual = output.seal();
    const remove = driver.db.prepare(
      `UPDATE temp.${name} SET count=count-1 WHERE digest=? AND count>0`
    );
    if (actual.byteLength)
      readVerifiedChanges(actual, read =>
        driver.visitChanges(read, row => {
          if (remove.run(rowDigest(row)).changes !== 1)
            throw new Error("复制安装产生未计划的事实副作用，保留原输入并回滚");
        })
      );
    if (driver.db.prepare(`SELECT 1 FROM temp.${name} WHERE count<>0 LIMIT 1`).get())
      throw new Error("复制安装缺少计划的事实效果，保留原输入并回滚");
  } finally {
    if (capturing) driver.stop();
    effects?.close();
    driver.db.exec(`DROP TABLE temp.${name}`);
  }
}
