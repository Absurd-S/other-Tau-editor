import { createHash } from "@tau/database-replication/crypto";
import type { MobileCaptureScope } from "./replica-capture";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const valid = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const maxEntries = 4096;

// 每库每阶段只保留一次完整核验的摘要。不能用于签发同步水位、接收原件或授权删除。
export function sessionCache(scope: MobileCaptureScope, phase: "capture" | "apply") {
  const key = `tau.mobile.sessions.${hash(scope.database)}.${phase}`;
  const { generation, sourceId, epoch, actor, profileHash } = scope.configuration;
  const binding = hash(JSON.stringify([1, key, generation, sourceId, epoch, actor, profileHash]));
  const checksum = (digest: string, entries: string[]) =>
    hash(JSON.stringify([binding, digest, entries]));
  return {
    read() {
      try {
        const raw = window.localStorage.getItem(key);
        if (!raw || raw.length > 300_000) return;
        const value: unknown = JSON.parse(raw);
        if (!Array.isArray(value) || value.length !== 3) return;
        const [digest, entries, signature] = value;
        if (
          valid(digest) &&
          Array.isArray(entries) &&
          entries.length <= maxEntries &&
          entries.every(valid) &&
          checksum(digest, entries) === signature
        )
          return { digest, entries: new Set<string>(entries) };
      } catch {
        console.warn("[replica] 对话摘要不可读，重新核验");
      }
    },
    save(digest: string, stamps: Set<string>) {
      if (stamps.size > maxEntries) return;
      const entries = [...stamps];
      try {
        window.localStorage.setItem(
          key,
          JSON.stringify([digest, entries, checksum(digest, entries)])
        );
      } catch {
        console.warn("[replica] 未能缓存对话摘要，下次重开时重新核验");
      }
    },
  };
}

export function sessionStamp(
  id: string,
  target: { revision: string; recordsRevision?: string; resourcesReady?: boolean }
) {
  if (!valid(target.revision) || !valid(target.recordsRevision) || !target.resourcesReady) return;
  return hash(JSON.stringify([id, target.revision, target.recordsRevision]));
}
