import { sha256 } from "@noble/hashes/sha2.js";
import { Buffer, encodeUtf8 } from "./bytes";

export const randomUUID = () => globalThis.crypto.randomUUID();
const nativeHash = globalThis.process?.getBuiltinModule?.("node:crypto").createHash;

interface ReplicaHash {
  update(value: string | Uint8Array): this;
  digest(encoding: "hex"): string;
}

export function createHash(algorithm: "sha256"): ReplicaHash {
  if (algorithm !== "sha256") throw new Error("复制摘要算法不受支持");
  if (nativeHash) return nativeHash(algorithm);
  const hash = sha256.create();
  return {
    update(value: string | Uint8Array) {
      const bytes = typeof value === "string" ? encodeUtf8(value) : value;
      hash.update(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      return this;
    },
    digest(encoding: "hex"): string {
      if (encoding !== "hex") throw new Error("复制摘要编码不受支持");
      return Buffer.from(hash.digest()).toString("hex");
    },
  };
}
