import * as Y from "yjs";
import type { RuntimeSession } from "./types";

// 连续输入只借用最近一篇正文的编码。按实际更新代次失效，纯删除也会递增。
let latest = new WeakMap<Y.Doc, { version: number; state: Uint8Array }>();

export function rememberEditState(session: RuntimeSession, state: Uint8Array) {
  const version = session.projectionVersion?.state;
  const doc = session.doc;
  if (
    session.info.mode !== "local" ||
    state.byteLength < 64 * 1024 ||
    version === undefined ||
    doc.gc ||
    doc.store.pendingStructs ||
    doc.store.pendingDs
  )
    return;
  latest = new WeakMap([[doc, { version, state }]]);
}

export function currentEditState(session: RuntimeSession) {
  const value = latest.get(session.doc);
  if (
    value &&
    value.version === session.projectionVersion?.state &&
    !session.doc.store.pendingStructs &&
    !session.doc.store.pendingDs
  )
    return value.state;
}

export function readEditState(session: RuntimeSession) {
  const previous = currentEditState(session);
  if (previous) return previous.slice();
  const state = Y.encodeStateAsUpdate(session.doc);
  rememberEditState(session, state);
  return currentEditState(session) ? state.slice() : state;
}
