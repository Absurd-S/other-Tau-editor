import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { RollupObjectRead } from "@tau/database-replication/rollup-maintenance";
import {
  bytesHash,
  ReplicaProviderSessionChanged,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { desktopReplicaJoinPages } from "./join-pages";

const overhead = 12 + 16;
type ExpectedProof = { nonce: string; digest: string; size: number };

function answer(name: string, nonce: string, bytes: Uint8Array) {
  return createHash("sha256")
    .update(`tau-object-v1\n${nonce}\n${name}\n`)
    .update(bytes)
    .digest("hex");
}

function unavailable(error: unknown) {
  if (
    error instanceof ReplicaProviderSessionChanged ||
    (typeof error === "object" && error !== null && "name" in error && error.name === "AbortError")
  )
    throw error;
  return null;
}

function seal(key: Buffer, name: string, bytes: Uint8Array) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(name));
  const data = cipher.update(bytes);
  return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]);
}

function open(key: Buffer, name: string, data: Uint8Array) {
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  cipher.setAAD(Buffer.from(name));
  cipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
}

/** 每次读取都重新向当前目标挑战，不能把本机命中或旧响应当作云端仍持有原件的依据。 */
export function desktopRollupReader(
  provider: ReplicaObjectProvider,
  target: string,
  directory: string,
  key: Buffer,
  budget = 256 * 1024 * 1024
): RollupObjectRead {
  const cache = desktopReplicaJoinPages(directory, budget);
  const missing = new Set<string>();
  const pending = new Map<
    string,
    { nonce: string; proof: string | null; expected?: ExpectedProof }
  >();
  const expected = new Map<string, ExpectedProof>();
  const take = (name: string) => {
    const value = expected.get(name);
    expected.delete(name);
    return value;
  };
  let adopting = false;
  // 预先计算下一次独立挑战的预期值。随机数只在发布成功后发出，内存中不保留页正文。
  const remember = (name: string, bytes: Uint8Array) => {
    if (
      !adopting &&
      name.includes("/rollups/parts/") &&
      !expected.has(name) &&
      expected.size < 24576
    ) {
      const nonce = randomBytes(32).toString("hex");
      expected.set(name, { nonce, digest: answer(name, nonce, bytes), size: bytes.length });
    }
    return bytes;
  };
  const check = () => {
    if (provider.targetIdentity !== target) throw new ReplicaProviderSessionChanged();
  };
  const read: RollupObjectRead = async (name, hit) => {
    const prepared = pending.get(name);
    pending.delete(name);
    const part = /\/(rollups\/parts|fields\/(?:chunks|pages|roots))\/([a-f0-9]{64})\.bin$/.exec(
      name
    );
    check();
    if (!part || (!provider.proveObject && !provider.proveObjects)) {
      const bytes = await provider.get(name);
      check();
      return bytes;
    }
    const hash = part[2],
      limit = Math.min(budget - overhead, (part[1] === "rollups/parts" ? 128 : 1) * 1024 * 1024);
    const slot = createHash("sha256").update(name).digest("hex");
    const cached = missing.has(name)
      ? undefined
      : await cache
          .read(slot, limit + overhead)
          .then(data => data && open(key, name, data))
          .catch(() => undefined);
    const valid = cached && cached.length <= limit && bytesHash(cached) === hash;
    if (valid) {
      const nonce = prepared?.nonce ?? randomBytes(32).toString("hex");
      check();
      const proof = prepared
        ? prepared.proof
        : await provider.proveObject?.(name, nonce).catch(unavailable);
      check();
      if (proof === answer(name, nonce, cached)) {
        hit?.(cached.length);
        return remember(name, cached);
      }
    }
    check();
    const bytes =
      valid && provider.getListed ? await provider.getListed(name) : await provider.get(name);
    check();
    // 缺失后即使旧副本仍可解密，补传也必须读回实际字节。
    if (!bytes) missing.add(name);
    else if (bytesHash(bytes) !== hash) throw new Error("REPLICA_ROLLUP_INVALID: 远端原件摘要不符");
    else if (!valid && bytes.length <= limit) {
      missing.delete(name);
      try {
        await cache.write(slot, seal(key, name, bytes));
      } catch {
        // 缓存写入不影响已取得的原件。
      }
    }
    check();
    return bytes && remember(name, bytes);
  };
  read.beginAdoption = () => {
    check();
    if (adopting) return;
    adopting = true;
    pending.clear();
    return async (name, part) => {
      check();
      const batch = pending.get(name);
      const saved = batch ? batch.expected : take(name);
      if (!saved || saved.size !== part.bytes || !name.endsWith("/" + part.hash + ".bin"))
        return false;
      pending.delete(name);
      const proof = batch
        ? batch.proof
        : await provider.proveObject?.(name, saved.nonce).catch(unavailable);
      check();
      if (proof === saved.digest) return true;
      // 挑战不符必须取回原件，不能再凭另一份缓存结果通过。
      missing.add(name);
      return false;
    };
  };
  if (provider.proveObjects)
    read.prepareRollup = async names => {
      pending.clear();
      check();
      if (
        !provider.proveObjects ||
        names.length < 2 ||
        names.length > 16 ||
        new Set(names).size !== names.length
      )
        return;
      // 请求可能已送达后才失败，发出前即消费随机数，回退不能重复使用。
      const saved = adopting ? names.map(take) : [];
      const challenges = names.map((name, i) => ({
        name,
        nonce: saved[i]?.nonce ?? randomBytes(32).toString("hex"),
      }));
      const proofs = await provider.proveObjects(challenges).catch(unavailable);
      check();
      // 整批无效时由逐页读取重新挑战。缺少单项证明时直接下载该页。
      if (!proofs || proofs.length !== names.length) return;
      for (const [i, { name, nonce }] of challenges.entries())
        pending.set(name, { nonce, proof: proofs[i], expected: saved[i] });
    };
  return read;
}
