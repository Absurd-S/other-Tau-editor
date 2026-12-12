import * as Y from "yjs";
import { createHash } from "node:crypto";
import {
  assertWhiteboardBudget,
  collectWhiteboardRelations,
  type WhiteboardSnapshot,
} from "@tau/collaboration";
import {
  prepareCandidate,
  checkpointFacts,
  type AppendInput,
  type PreparedAppend,
} from "./prepare-append";
import {
  IsolatedWhiteboardCandidate,
  reachedWhiteboardByteThreshold,
} from "@tau/collaboration/whiteboard-checkpoint";
import { AppendCheckpointEncoder } from "./append-checkpoint-encoder";
import {
  prepareProjection,
  ProjectionCache,
} from "@tau/database-replication/main/whiteboard-snapshot";

interface Candidate {
  encoder: AppendCheckpointEncoder;
  facts: PreparedAppend["facts"];
  bytes: number;
  cache: ProjectionCache;
  hash: string;
  model: IsolatedWhiteboardCandidate;
  snapshot: WhiteboardSnapshot;
  retained: PreparedAppend["retained"];
  relations: PreparedAppend["projection"]["relations"];
}

const digest = (state: Uint8Array) => createHash("sha256").update(state).digest("hex");

/** 新线程从已验证字节恢复一份私有基线，未确认的输入不能借用其它会话的校验结果。 */
function restoreCandidate(state: Uint8Array, hash: string): Candidate {
  assertWhiteboardBudget({ documentBytes: state.length });
  const model = new IsolatedWhiteboardCandidate(new Y.Doc({ gc: false }));
  try {
    Y.applyUpdate(model.doc, state);
    if (model.doc.store.pendingDs || model.doc.store.pendingStructs)
      throw new Error("MISSING_DEPENDENCIES: 白板检查点缺少先行结构");
    return {
      hash,
      model,
      bytes: state.length,
      snapshot: model.read(),
      relations: collectWhiteboardRelations(model),
      retained: collectWhiteboardRelations(model, true).map(ref => ref.target),
      facts: checkpointFacts(model, state.length),
      cache: new ProjectionCache(),
      encoder: new AppendCheckpointEncoder(),
    };
  } catch (error) {
    model.doc.destroy();
    throw error;
  }
}

function candidateKind(update: Uint8Array) {
  if (!(update instanceof Uint8Array) || update.byteLength > 64 * 1024) return false;
  const { structs } = Y.decodeUpdate(update);
  if (
    structs.length &&
    structs.every(s => s instanceof Y.Item && s.content instanceof Y.ContentString)
  )
    return "text";
  if (
    structs.some(
      s =>
        s instanceof Y.Item &&
        ((Object.is(s.parent, "whiteboard:elements") && s.content instanceof Y.ContentType) ||
          (s.content instanceof Y.ContentAny &&
            s.content.arr.some(
              value => value && typeof value === "object" && Object.hasOwn(value, "rotation")
            )))
    )
  )
    return "elements";
}

/** 只允许把新增的普通字符写入一个已存在的正文槽。历史删除集必须已经被基线覆盖。 */
function appendCharacters(candidate: Candidate, update: Uint8Array) {
  const { model, snapshot } = candidate;
  const doc = model.doc;
  const roots = doc.share.size;
  let content: Y.XmlText | undefined,
    transactions = 0;
  const check = (transaction: Y.Transaction) => {
    // Yjs 整理文本格式时也会发空事务，只忽略时钟、删除和可见值均未变化的通知。
    if (
      !transaction.changed.size &&
      !transaction.deleteSet.clients.size &&
      transaction.beforeState.size === transaction.afterState.size &&
      [...transaction.afterState].every(
        ([client, end]) => transaction.beforeState.get(client) === end
      )
    )
      return;
    transactions++;
    if (transaction.deleteSet.clients.size || transaction.changed.size !== 1) return;
    const [text] = transaction.changed.keys();
    if (!(text instanceof Y.XmlText) || text._item?.parentSub !== "content" || text._item.deleted)
      return;
    for (const [client, end] of transaction.afterState) {
      let clock = transaction.beforeState.get(client) ?? 0;
      while (clock < end) {
        const item = Y.getItem(doc.store, Y.createID(client, clock));
        if (
          !(item instanceof Y.Item) ||
          item.parent !== text ||
          item.parentSub !== null ||
          item.deleted ||
          !(item.content instanceof Y.ContentString)
        )
          return;
        clock = item.id.clock + item.length;
      }
    }
    content = text;
  };
  doc.on("afterTransaction", check);
  try {
    Y.applyUpdate(doc, update);
  } finally {
    doc.off("afterTransaction", check);
  }
  if (
    !content ||
    transactions !== 1 ||
    doc.share.size !== roots ||
    doc.store.pendingDs ||
    doc.store.pendingStructs
  )
    return;
  const record = content.parent;
  if (
    !(record instanceof Y.Map) ||
    record.get("content") !== content ||
    !(record.parent instanceof Y.Map)
  )
    return;
  const pool = record.parent;
  for (const page of snapshot.pages) {
    const index = page.children.findIndex(node => {
      const body = node.fieldBindings.body;
      return (
        body?.mode === "richtext" &&
        Object.is(doc.share.get(`node-tree:roots:${body.rootId}:nodes`), pool)
      );
    });
    if (index < 0) continue;
    const target = page.children[index];
    const body = model.richText(target.id).read();
    const children = [...page.children];
    children[index] = { ...target, body };
    return { ...snapshot, pages: snapshot.pages.map(p => (p === page ? { ...p, children } : p)) };
  }
}

/** 只在 Worker 内持有一份候选。未落盘、失败、换基线均不能把旧候选当作确认状态。 */
export class WhiteboardAppendCandidate {
  private previous?: Candidate;

  async prepare(input: AppendInput): Promise<PreparedAppend> {
    let base = this.previous;
    this.previous = undefined;
    try {
      const kind = candidateKind(input.update);
      const hash = base || input.validatedHash ? digest(input.state) : undefined;
      if (base && base.hash !== hash) {
        base.model.doc.destroy();
        base = undefined;
      }
      if (!base && kind && hash && hash === input.validatedHash)
        base = restoreCandidate(input.state, hash);
      let previous = base?.model;
      if (base && kind === "text") {
        // 纯字符证明失败后也必须丢弃尝试过写入的基线。
        previous = undefined;
        const snapshot = appendCharacters(base, input.update);
        if (snapshot) {
          const state = base.encoder.encode(base.model.doc);
          assertWhiteboardBudget({ documentBytes: state.byteLength });
          const projection = prepareProjection(input.identity, base.model, input.revision, state, {
            snapshot,
            relations: base.relations,
            cache: base.cache,
          });
          // 字符写入不改变保留图，只有越过编码阈值才会改变回收判定。
          const facts =
            reachedWhiteboardByteThreshold(base.bytes) ===
            reachedWhiteboardByteThreshold(state.length)
              ? base.facts
              : checkpointFacts(base.model, state.length);
          this.previous = { ...base, snapshot, hash: digest(state), facts, bytes: state.length };
          return { projection, retained: base.retained, facts, bodyOnly: true };
        }
      }
      if (base && kind === "elements") {
        previous = undefined;
        const { encoder } = base;
        const state = base.model.tryElementUpdate(input.update, doc => encoder.encode(doc));
        if (state) {
          const snapshot = base.model.read();
          const relations = collectWhiteboardRelations(base.model);
          const retained = collectWhiteboardRelations(base.model, true).map(ref => ref.target);
          const facts = checkpointFacts(base.model, state.length);
          const projection = prepareProjection(input.identity, base.model, input.revision, state, {
            snapshot,
            relations,
            cache: base.cache,
          });
          this.previous = {
            ...base,
            snapshot,
            relations,
            retained,
            facts,
            hash: digest(state),
            bytes: state.length,
          };
          return { projection, retained, facts, bodyOnly: false };
        }
      }
      const { model, result } = await prepareCandidate(input, previous);
      this.previous = {
        encoder: new AppendCheckpointEncoder(),
        cache: new ProjectionCache(),
        model,
        facts: result.facts,
        bytes: result.projection.state.length,
        hash: digest(result.projection.state),
        snapshot: model.read(),
        relations: result.projection.relations,
        retained: result.retained,
      };
      return result;
    } finally {
      if (this.previous?.model !== base?.model) base?.model.doc.destroy();
    }
  }
}
