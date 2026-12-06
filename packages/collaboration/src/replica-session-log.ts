import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  canonicalJson,
  readObject,
  resourceReferenceId,
  resourceValueReference,
  sqlValue,
  type ReplicaValueCodec,
  type SqlValue,
} from "@tau/db-schema/replication";
import { immutableJsonValueReplicaCodec } from "./replica-json-value";

export interface SessionLogRecord {
  readonly session: string;
  readonly kind: "original" | "header" | "entry";
  readonly nativeId: string;
  readonly parent: string | null;
  readonly links: Readonly<Record<string, string>>;
  readonly blob: string;
  readonly assets: Readonly<Record<string, string>>;
  readonly unverifiedAssets: readonly string[];
}
export type SessionLog = Readonly<Record<string, SessionLogRecord>>;
const hash = /^[0-9a-f]{64}$/;
const identity = /^[A-Za-z0-9_-]+$/;
const key = (record: SessionLogRecord) =>
  bytesToHex(sha256(new TextEncoder().encode(canonicalJson(record))));

export function readSessionLogRecord(input: unknown): SessionLogRecord {
  const record = readObject(input);
  if (
    Object.keys(record).sort().join(",") !==
      "assets,blob,kind,links,nativeId,parent,session,unverifiedAssets" ||
    typeof record.session !== "string" ||
    !identity.test(record.session) ||
    typeof record.nativeId !== "string" ||
    !identity.test(record.nativeId) ||
    !["original", "header", "entry"].includes(String(record.kind)) ||
    !(record.parent === null || (typeof record.parent === "string" && hash.test(record.parent))) ||
    (record.kind !== "entry" && (record.nativeId !== record.session || record.parent !== null))
  )
    throw new Error("会话日志记录身份或结构无效");
  resourceReferenceId(record.blob as string);
  for (const target of Object.values(readObject(record.links)))
    if (typeof target !== "string" || !hash.test(target)) throw new Error("会话日志内部引用无效");
  for (const reference of Object.values(readObject(record.assets)))
    resourceReferenceId(reference as string);
  if (
    !Array.isArray(record.unverifiedAssets) ||
    record.unverifiedAssets.some(
      path => typeof path !== "string" || !Object.hasOwn(readObject(record.assets), path)
    ) ||
    new Set(record.unverifiedAssets).size !== record.unverifiedAssets.length
  )
    throw new Error("会话历史附件见证无效");
  return record as unknown as SessionLogRecord;
}
export function readSessionLog(input: unknown): SessionLog {
  const log = readObject(input);
  for (const [id, raw] of Object.entries(log))
    if (key(readSessionLogRecord(raw)) !== id) throw new Error("会话日志记录摘要不一致");
  return log as unknown as SessionLog;
}
export function sessionLogRecord(record: SessionLogRecord): SessionLog {
  return readSessionLog({ [key(record)]: record });
}
function sqlRecord(values: readonly SqlValue[]) {
  if (values.length !== 1 || values[0]?.kind !== "text") throw new Error("会话日志要求JSON文本");
  return readSessionLogRecord(JSON.parse(values[0].value));
}
const targets = (record: SessionLogRecord) => [
  ...Object.values(record.links),
  ...(record.parent ? [record.parent] : []),
];
const immutable = immutableJsonValueReplicaCodec(readSessionLogRecord);

/** 每条原字节独立寻址，追加不会重新捕获、编码或发布既有记录。 */
export const sessionRecordReplicaCodec: ReplicaValueCodec = {
  ...immutable,
  diagnosticKind: "chat",
  references(value) {
    const record = sqlRecord(immutable.toSql(value));
    return [
      ...[record.blob, ...Object.values(record.assets)].map(resourceValueReference),
      ...targets(record).map(id => ({
        required: true,
        target: {
          table: "chat_session_records",
          birth: "keyed",
          key: canonicalJson([["id", { kind: "values", values: [sqlValue(id)] }]]),
        },
      })),
    ];
  },
  rowValidation: {
    reads: ["chat_session_records"],
    cacheable: true,
    validate(row, read) {
      const record = sqlRecord([row.material]);
      if (
        row.id?.kind !== "text" ||
        row.id.value !== key(record) ||
        row.session_id?.kind !== "text" ||
        row.session_id.value !== record.session
      )
        throw new Error("会话日志记录摘要或拥有者不一致");
      for (const id of targets(record)) {
        const target = read("chat_session_records", [sqlValue(id)]);
        const parent = target && sqlRecord([target.material]);
        if (!parent || parent.kind !== "entry" || parent.session !== record.session)
          throw new Error("会话日志缺少同会话历史引用");
      }
    },
  },
};
