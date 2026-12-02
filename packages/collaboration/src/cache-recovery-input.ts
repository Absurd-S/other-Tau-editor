import * as Y from "yjs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { NodeTree } from "./node-tree";
import { replaceText } from "./shared-values";

/** 在原件上生成操作，再检查合入结果；当前文档不参与生成恢复身份或编辑位置。 */
export function recoverCacheInput(options: {
  candidate: Y.Doc;
  archived: Y.Doc;
  sourceKey: string;
  input: readonly string[];
  node: string;
  field: string;
  base: string;
  value: string;
}): boolean {
  const { candidate, archived, node, field, base, value } = options;
  if (archived.store.pendingStructs || archived.store.pendingDs) return false;
  const state = Y.encodeStateAsUpdate(archived);
  const hash = bytesToHex(
    sha256(
      new TextEncoder().encode(
        JSON.stringify([
          "tau-cache-input@1",
          options.sourceKey,
          options.input,
          bytesToHex(sha256(state)),
          node,
          field,
          base,
          value,
        ])
      )
    )
  );
  const clientId = Number.parseInt(hash.slice(0, 13), 16);
  // 已存在的身份可能来自已撤销的恢复或无关碰撞，不能重新分配身份再执行输入。
  if (archived.store.clients.has(clientId) || candidate.store.clients.has(clientId)) return false;
  const input = new Y.Doc({ gc: false }),
    merged = new Y.Doc({ gc: false });
  const inputTree = new NodeTree(input),
    mergedTree = new NodeTree(merged);
  try {
    Y.applyUpdate(input, state);
    if (
      !inputTree.nodes.has(node) ||
      inputTree.isDeleted(node) ||
      !inputTree.contract(node)?.textFields.includes(field) ||
      inputTree.textField(node, field).toString() !== base
    )
      return false;
    input.clientID = clientId;
    const before = Y.encodeStateVector(input);
    input.transact(() => replaceText(inputTree.textField(node, field), value));
    const update = Y.encodeStateAsUpdate(input, before);
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(candidate));
    Y.applyUpdate(merged, update);
    if (mergedTree.textField(node, field).toString() !== value) return false;
    Y.applyUpdate(candidate, update);
    return true;
  } finally {
    inputTree.dispose();
    mergedTree.dispose();
    input.destroy();
    merged.destroy();
  }
}
