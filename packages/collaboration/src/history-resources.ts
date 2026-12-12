import * as Y from "yjs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  canonicalJson,
  RESOURCE_REFERENCE_PREFIX,
  resourceReferenceId,
} from "@tau/db-schema/replication";
import { collectNodeDocumentResources } from "./node-document";
import { readDocumentIdentity } from "./document-version";
import { isSafeResource } from "./resource-policy";

export interface HistoryResourceVersion {
  id: string;
  document_id: string;
  version_key: string;
  previous_id: string | null;
  target_id: string | null;
  checkpoint: number;
  metadata: string;
  state: Uint8Array | null;
  retired: number;
}

export function historyResourcePayloadHash<T>(
  version: HistoryResourceVersion,
  digest: (bytes: Uint8Array) => T
): T {
  const header = new TextEncoder().encode(
    canonicalJson([
      version.id,
      version.document_id,
      version.version_key,
      version.previous_id,
      version.target_id,
      Number(version.checkpoint),
      version.metadata,
      Number(version.retired),
    ])
  );
  const payload = new Uint8Array(header.length + (version.state?.length ?? 0));
  payload.set(header);
  if (version.state) payload.set(version.state, header.length);
  return digest(payload);
}

const isExternal = (reference: string, banner: unknown) =>
  !reference.startsWith("tau-collab") &&
  (isSafeResource(reference) ||
    (reference === banner &&
      /^(?:#|[a-z-]+$|(?:rgb|hsl)a?\(|(?:repeating-)?(?:linear|radial|conic)-gradient\(|var\(|url\()/i.test(
        reference
      ) &&
      isSafeResource(reference, "bannerBg")));

export function inspectNodeDocumentResources<T>(doc: Y.Doc, digest: (bytes: Uint8Array) => T) {
  const resources = new Set<string>(),
    unresolved = new Set<string>(),
    banner = doc.getMap("meta").get("bannerBg");
  for (const reference of collectNodeDocumentResources(doc)) {
    if (reference.startsWith(RESOURCE_REFERENCE_PREFIX))
      resources.add(resourceReferenceId(reference));
    else if (!isExternal(reference, banner)) unresolved.add(reference);
  }
  return {
    resources: [...resources].sort(),
    unresolved: [...unresolved].map(reference => digest(new TextEncoder().encode(reference))),
  };
}

/** 摘要端口可同步或异步；回放原件只在计算期间持有，不访问本机文件。 */
export function historyResourceValue<T>(
  version: HistoryResourceVersion,
  replay: () => Y.Doc,
  digest: (bytes: Uint8Array) => T
) {
  if (Number(version.retired) === 1 && !version.state)
    return {
      payloadHash: historyResourcePayloadHash(version, digest),
      stateHash: null,
      resources: [] as string[],
      unresolved: [digest(new TextEncoder().encode("retired-history-payload"))],
    };
  const doc = replay();
  try {
    const resources = inspectNodeDocumentResources(doc, digest);
    return {
      payloadHash: historyResourcePayloadHash(version, digest),
      stateHash: digest(Y.encodeStateAsUpdate(doc)),
      ...resources,
    };
  } finally {
    doc.destroy();
  }
}

export function historyResourceChain(
  target: HistoryResourceVersion,
  read: (id: string) => HistoryResourceVersion | undefined
): HistoryResourceVersion[] {
  const chain: HistoryResourceVersion[] = [],
    seen = new Set<string>();
  let current = target,
    total = 0;
  for (;;) {
    if (seen.has(current.id) || current.document_id !== target.document_id || !current.state)
      throw new Error("历史准入身份链不完整或存在循环");
    seen.add(current.id);
    chain.push(current);
    total += current.state.byteLength;
    if (total > 64 * 1024 * 1024 || chain.length > 8192)
      throw new Error("历史准入回放超过接纳预算，原材料保留");
    if (current.checkpoint) break;
    if (!current.previous_id) throw new Error("历史准入缺少检查点");
    const prior = read(current.previous_id);
    if (!prior) throw new Error("历史准入缺少前一版本");
    current = prior;
  }
  return chain.reverse();
}

function matchesLocalBaseline(part: HistoryResourceVersion): boolean {
  if (part.checkpoint !== 1 || !part.state || JSON.parse(part.metadata).kind !== "baseline")
    return false;
  const revision = bytesToHex(sha256(part.state));
  if (part.version_key === `base:${revision}`) return true;

  // 主库归档以正文 ID 为来源，桌面缓存则以 [资料库来源, 正文 ID] 为来源。
  const prefix = "observed-base:";
  if (!part.version_key.startsWith(prefix)) return false;
  const key: unknown = JSON.parse(part.version_key.slice(prefix.length));
  if (!Array.isArray(key) || typeof key[0] !== "string") return false;
  const source = key[0];
  if (source !== part.document_id) {
    const cache: unknown = JSON.parse(source);
    if (!Array.isArray(cache) || typeof cache[0] !== "string" || !cache[0]) return false;
    if (source !== canonicalJson([cache[0], part.document_id])) return false;
  }
  return part.version_key === prefix + canonicalJson([source, revision, part.metadata]);
}

export function replayHistoryResourceChain(
  target: HistoryResourceVersion,
  chain: readonly HistoryResourceVersion[]
): Y.Doc {
  const doc = new Y.Doc({ gc: false });
  try {
    let identity: ReturnType<typeof readDocumentIdentity> | undefined;
    for (const part of chain) {
      Y.applyUpdate(doc, part.state as Uint8Array);
      if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("历史准入缺少先行结构");
      const current = readDocumentIdentity(doc);
      if (!identity) {
        if (
          current.documentId !== target.document_id &&
          (!/^local:[a-f0-9]{64}$/.test(current.documentId) || !matchesLocalBaseline(part))
        )
          throw new Error("历史准入的正文身份不匹配");
        identity = current;
      } else if (
        current.documentId !== identity.documentId ||
        current.baselineId !== identity.baselineId ||
        current.epoch !== identity.epoch ||
        current.version !== identity.version
      )
        throw new Error("历史准入不能更换原文档身份");
    }
    if (!identity) throw new Error("历史准入缺少原始检查点");
    return doc;
  } catch (error) {
    doc.destroy();
    throw new Error("历史准入回放无效，原材料保留", { cause: error });
  }
}
