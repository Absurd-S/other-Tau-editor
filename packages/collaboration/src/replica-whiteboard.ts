import * as Y from "yjs";
import {
  nativeValue,
  sqlValue,
  canonicalJson,
  type ReplicaValueCodec,
  type FieldValue,
} from "@tau/db-schema/replication";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { collectWhiteboardRelations } from "./whiteboard-relations";
import { WhiteboardModel } from "./whiteboard-model";
import { assertStableDocumentIdentity } from "./node-document";
import { readDocumentIdentity } from "./document-version";
import { collectWhiteboardDocumentResources } from "./whiteboard-document";
import { isSafeResource } from "./resource-policy";
import { readResourceAliases } from "./replica-resource-aliases";

const roots = [
  "meta",
  "whiteboard:meta",
  "whiteboard:title",
  "whiteboard:pages",
  "whiteboard:presentations",
  "whiteboard:presentation-order",
  "whiteboard:page-order",
  "whiteboard:elements",
  "whiteboard:orders",
  "whiteboard:strings",
  "whiteboard:creations",
  "node-tree:contracts",
];

/** 主库同步必须在宿主提供的摘要校验后接纳模型，不能只信任投影 JSON。 */
export function whiteboardReplicaCodec(
  verifyContracts: (value: unknown) => ContentContractDictionary
): ReplicaValueCodec {
  type VerifiedBoard = { model: WhiteboardModel; state: Uint8Array };
  const open = (value: FieldValue, prior?: VerifiedBoard): VerifiedBoard => {
    const encoded = value.kind === "values" && value.values.length === 1 && value.values[0],
      raw = encoded && nativeValue(encoded);
    if (!(raw instanceof Uint8Array)) throw new Error("白板状态必须是单列二进制");
    const doc = new Y.Doc({ gc: false });
    try {
      if (prior) Y.applyUpdate(doc, prior.state);
      Y.applyUpdate(doc, raw);
      if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("白板状态缺少先行结构");
      const model = new WhiteboardModel(doc),
        dictionary = verifyContracts(model.contracts.toJSON());
      const state = model.validateWithContracts(dictionary, prior?.model);
      const allowed = new Set(roots);
      for (const record of model.elements.values()) {
        const binding = record.get("fieldBindings") as { body?: { mode: string; rootId: string } };
        if (binding.body?.mode === "richtext") {
          const prefix =
            binding.body.rootId === "content"
              ? "node-tree"
              : `node-tree:roots:${binding.body.rootId}`;
          for (const suffix of ["nodes", "root", "creations", "segments"])
            allowed.add(`${prefix}:${suffix}`);
        }
      }
      if ([...doc.share.keys()].some(key => !allowed.has(key)))
        throw new Error("白板包含未声明的文档根");
      if (doc.share.has("meta")) {
        const meta = doc.getMap("meta");
        if (
          readDocumentIdentity(doc).version !== 3 ||
          meta.get("kind") !== "whiteboard" ||
          meta._start !== null ||
          [...meta.keys()].some(
            key => !["version", "kind", "documentId", "baselineId", "epoch"].includes(key)
          )
        )
          throw new Error("白板共享信封类型无效");
      }
      if (prior) {
        const previous = prior.model.doc;
        if (previous.share.has("meta") !== doc.share.has("meta"))
          throw new Error("普通复制不能切换白板共享基线");
        if (previous.share.has("meta")) {
          if (
            canonicalJson(readDocumentIdentity(previous)) !==
            canonicalJson(readDocumentIdentity(doc))
          )
            throw new Error("普通复制不能切换白板共享基线");
          assertStableDocumentIdentity(doc, previous);
        }
      }
      return { model, state };
    } catch (error) {
      doc.destroy();
      throw error;
    }
  };
  const close = ({ model }: VerifiedBoard) => {
    model.dispose();
    model.doc.destroy();
  };
  const toSql: ReplicaValueCodec["toSql"] = value => {
    const board = open(value);
    try {
      return [sqlValue(board.state)];
    } finally {
      close(board);
    }
  };
  return {
    diagnosticKind: "yjs",
    fromSql(values, previous) {
      const next: FieldValue = { kind: "values", values };
      const board = open(next);
      let before: VerifiedBoard | undefined;
      try {
        if (!previous) return { kind: "values", values: [sqlValue(board.state)] };
        before = open(previous);
        // 仍校验合并结果，不能因当前状态单独合法就允许它替换原基线。
        close(open(next, before));
        const vector = Y.encodeStateVector(before.model.doc);
        return {
          kind: "values",
          values: [sqlValue(Y.encodeStateAsUpdate(board.model.doc, vector))],
        };
      } finally {
        if (before) close(before);
        close(board);
      }
    },
    toSql,
    normalizeSql(values) {
      return toSql({ kind: "values", values });
    },
    merge(left, right) {
      const before = open(left);
      let candidate: VerifiedBoard | undefined;
      try {
        candidate = open(right, before);
        return { kind: "values", values: [sqlValue(candidate.state)] };
      } finally {
        if (candidate) close(candidate);
        close(before);
      }
    },
    references(value) {
      const board = open(value);
      try {
        return collectWhiteboardRelations(board.model, true).map(({ target }) => ({
          required: false,
          target: {
            table: "entity_identities",
            birth: "keyed",
            key: canonicalJson([
              ["entity_id", { kind: "values", values: [sqlValue(target.entityId)] }],
              ["entity_kind", { kind: "values", values: [sqlValue(target.kind)] }],
            ]),
          },
        }));
      } finally {
        close(board);
      }
    },
  };
}

/** 换代使用完整基线，同代次仍合并原Yjs增量。 */
export function whiteboardDocumentReplicaCodec(
  verifyContracts: (value: unknown) => ContentContractDictionary
): ReplicaValueCodec {
  const state = whiteboardReplicaCodec(verifyContracts);
  const read = (value: FieldValue) => {
    if (value.kind !== "values" || value.values.length !== 3) throw new Error("白板代次材料无效");
    const [bytes, epoch, hash] = value.values;
    if (
      !bytes ||
      epoch?.kind !== "integer" ||
      BigInt(epoch.value) < 0n ||
      hash?.kind !== "text" ||
      !/^[a-f0-9]{64}$/.test(hash.value)
    )
      throw new Error("白板代次或出生摘要无效");
    return { state: { kind: "values", values: [bytes] } as FieldValue, epoch, hash };
  };
  const wrap = (
    field: FieldValue,
    epoch: ReturnType<typeof read>["epoch"],
    hash: ReturnType<typeof read>["hash"]
  ): FieldValue => {
    if (field.kind !== "values" || field.values.length !== 1) throw new Error("白板状态列数无效");
    return { kind: "values", values: [field.values[0]!, epoch, hash] };
  };
  return {
    diagnosticKind: "yjs",
    fromSql(values, previous, context) {
      const next = read({ kind: "values", values }),
        before = previous && read(previous);
      if (
        before &&
        (BigInt(next.epoch.value) < BigInt(before.epoch.value) ||
          (next.epoch.value === before.epoch.value && next.hash.value !== before.hash.value))
      )
        throw new Error("白板新基线必须递增代次，原状态保留");
      return wrap(
        state.fromSql(
          [values[0]!],
          before?.epoch.value === next.epoch.value ? before.state : undefined,
          context
        ),
        next.epoch,
        next.hash
      );
    },
    toSql(value) {
      const current = read(value);
      return [...state.toSql(current.state), current.epoch, current.hash];
    },
    normalizeSql(values) {
      const current = read({ kind: "values", values });
      return [...state.normalizeSql!([values[0]!]), current.epoch, current.hash];
    },
    merge(left, right) {
      const a = read(left),
        b = read(right),
        order = BigInt(a.epoch.value) - BigInt(b.epoch.value);
      if (order !== 0n || a.hash.value !== b.hash.value) {
        const selected = order > 0n || (order === 0n && a.hash.value > b.hash.value) ? left : right;
        const current = read(selected);
        state.toSql(current.state);
        return selected;
      }
      return wrap(state.merge(a.state, b.state), a.epoch, a.hash);
    },
    references: value => state.references!(read(value).state),
    rowValidation: {
      reads: [],
      cacheable: true,
      validate(row) {
        const bytes = row.state,
          aliases = readResourceAliases([row.resources!]);
        if (bytes?.kind !== "blob") throw new Error("白板资源校验缺少状态");
        const doc = new Y.Doc({ gc: false });
        try {
          const raw = nativeValue(bytes);
          if (!(raw instanceof Uint8Array)) throw new Error("白板资源状态无效");
          Y.applyUpdate(doc, raw);
          for (const reference of collectWhiteboardDocumentResources(doc))
            if (
              !(/^https?:\/\//i.test(reference) && isSafeResource(reference)) &&
              !Object.hasOwn(aliases, reference)
            )
              throw new Error("白板原资源尚未准备，原材料保留");
        } finally {
          doc.destroy();
        }
      },
    },
  };
}
