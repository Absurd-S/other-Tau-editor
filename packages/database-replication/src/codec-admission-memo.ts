import { isReplicaBytes } from "./bytes";
import {
  canonicalJson,
  type ReplicaCodecs,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { createHash } from "./crypto";
import type { NativeScalar } from "./driver";
import type { ReplicaRowAddress } from "./codec-admissions";

type Rule = NonNullable<ReplicaCodecs[string]["rowValidation"]>;
export interface AdmissionRead {
  readonly address: ReplicaRowAddress;
  readonly signature: string;
}
interface Proof {
  scan: number;
  readonly reads: readonly AdmissionRead[];
  readonly bytes: number;
}
const maxBytes = 4 * 1024 * 1024;
const memoByProfile = new Map<string, CodecAdmissionMemo>();

/** 只记已成功纯校验的输入摘要与实际读取地址，不保留正文或二进制。 */
export class CodecAdmissionMemo {
  private readonly entries = new Map<string, Proof>();
  private readonly rules = new WeakMap<Rule["validate"], number>();
  private nextRule = 0;
  private bytes = 0;
  private scan = 0;
  beginScan() {
    this.scan++;
  }
  static for(profile: ReplicationProfile) {
    let memo = memoByProfile.get(profile.hash);
    if (!memo) {
      memo = new CodecAdmissionMemo();
    } else memoByProfile.delete(profile.hash);
    memoByProfile.set(profile.hash, memo);
    while (memoByProfile.size > 4) {
      const first = memoByProfile.keys().next().value;
      if (first === undefined) break;
      memoByProfile.delete(first);
    }
    return memo;
  }
  key(rule: Rule, address: ReplicaRowAddress, signature: string) {
    let id = this.rules.get(rule.validate);
    if (id === undefined) {
      id = ++this.nextRule;
      this.rules.set(rule.validate, id);
    }
    return canonicalJson([
      id,
      rule.reads,
      rule.readColumns ?? null,
      !!rule.requiresExistingReads,
      address.table,
      address.key,
      signature,
    ]);
  }
  get(key: string) {
    const known = this.entries.get(key);
    if (known) {
      known.scan = this.scan;
      this.entries.delete(key);
      this.entries.set(key, known);
    }
    return known;
  }
  set(key: string, reads: readonly AdmissionRead[], scanning: boolean) {
    let bytes = key.length * 2 + 72;
    if (bytes > maxBytes) return;
    for (const read of reads) {
      bytes += canonicalJson(read).length * 2 + 2;
      if (bytes > maxBytes) return;
    }
    const previous = this.entries.get(key);
    if (previous) {
      this.bytes -= previous.bytes;
      this.entries.delete(key);
    }
    while (this.bytes + bytes > maxBytes) {
      const first = this.entries.entries().next().value;
      if (!first) break;
      // 顺扫不能挤掉本轮和上轮仍在使用的依据。单行更新照常替换最久未访问项。
      if (scanning && first[1].scan >= this.scan - 1) return;
      this.entries.delete(first[0]);
      this.bytes -= first[1].bytes;
    }
    this.entries.set(key, { reads, bytes, scan: this.scan });
    this.bytes += bytes;
  }
}

export function admissionRowSignature(
  row: Readonly<Record<string, NativeScalar>> | undefined,
  columns: readonly string[]
): string {
  if (!row) return "absent";
  const hash = createHash("sha256");
  // 相邻文字列使用相同的规范字节流，减少 WebView 中逐列编码和摘要更新。
  let text = "";
  for (const column of columns) {
    const value = row[column] ?? null;
    if (isReplicaBytes(value)) {
      hash.update(text + JSON.stringify([column, "blob", value.byteLength])).update(value);
      text = "";
    } else if (typeof value === "bigint")
      text += JSON.stringify([column, "integer", String(value)]);
    else if (typeof value === "number") {
      const bits = new Uint8Array(8);
      new DataView(bits.buffer).setFloat64(0, value, false);
      hash.update(text + JSON.stringify([column, "real"])).update(bits);
      text = "";
    } else text += JSON.stringify([column, value === null ? "null" : "text", value]);
    if (text.length >= 65536) {
      hash.update(text);
      text = "";
    }
  }
  if (text) hash.update(text);
  return hash.digest("hex");
}
