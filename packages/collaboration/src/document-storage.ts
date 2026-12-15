import { unzlibSync, zlibSync } from "fflate";
import { sha256 } from "@noble/hashes/sha2.js";
import { NODE_DOCUMENT_MAX_BYTES } from "./node-document";

const nativeHash = globalThis.process?.getBuiltinModule?.("node:crypto").createHash;
const digest = (bytes: Uint8Array) =>
  nativeHash ? nativeHash("sha256").update(bytes).digest() : sha256(bytes);

// 十个连续的延续位不能是 Yjs update 的合法首个 varUint。
const tag = new Uint8Array([...Array(10).fill(255), 84, 68, 1]);
const header = tag.length + 4 + 32;
export function readDocumentState(bytes: Uint8Array): Uint8Array {
  if (bytes[0] !== 255 || !tag.every((v, i) => bytes[i] === v)) return bytes;
  const invalid = () => new Error("正文检查点压缩数据损坏，原数据已保留");
  if (bytes.length <= header || bytes.length > NODE_DOCUMENT_MAX_BYTES) throw invalid();
  const size = new DataView(bytes.buffer, bytes.byteOffset + tag.length, 4).getUint32(0);
  if (!size || size > NODE_DOCUMENT_MAX_BYTES) throw invalid();
  let raw: Uint8Array;
  try {
    raw = unzlibSync(bytes.subarray(header), { out: new Uint8Array(size + 1) });
  } catch {
    throw invalid();
  }
  if (raw.length !== size || !digest(raw).every((v, i) => v === bytes[tag.length + 4 + i]))
    throw invalid();
  return raw;
}

export function storeDocumentState(raw: Uint8Array): Uint8Array {
  if (raw.length < 512 || raw.length > NODE_DOCUMENT_MAX_BYTES) return raw;
  const compressed = zlibSync(raw, { level: 3 });
  if (compressed.length + header >= raw.length) return raw;
  const result = new Uint8Array(header + compressed.length);
  result.set(tag);
  new DataView(result.buffer).setUint32(tag.length, raw.length);
  result.set(digest(new Uint8Array(raw.buffer, raw.byteOffset, raw.length)), tag.length + 4);
  result.set(compressed, header);
  const restored = readDocumentState(result);
  if (!raw.every((byte, i) => byte === restored[i])) throw new Error("正文压缩回读不一致");
  return result;
}
