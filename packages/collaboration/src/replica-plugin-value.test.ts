import { expect, it } from "vitest";
import { pluginValueReplicaCodec } from "./replica-plugin-value";
import {
  canonicalJson,
  decodeCodecSqlReferences,
  encodeCodecSqlReferences,
  sqlValue,
  withCodecValueReferences,
  type ReplicationField,
  type SqlValue,
} from "@tau/db-schema/replication";
import {
  PLUGIN_REFERENCE_TABLES,
  type PluginStorageDeclaration,
} from "@tau/db-schema/plugin-storage";

const codec = pluginValueReplicaCodec(["data", "update_time", "storage_contract"], 0, 2);
const field: ReplicationField = {
  id: "plugin",
  columns: ["data", "update_time", "storage_contract"],
  codec: "plugin-value",
  codecReferences: [
    ...[...new Set(Object.values(PLUGIN_REFERENCE_TABLES))].map(targetTable => ({
      targetTable,
      required: false,
    })),
    { targetTable: "resource_blobs", required: true },
  ],
};
const version = (clock: number) => ({
  actor: "a",
  event: `a#${clock}`,
  clock: String(clock),
  sequence: String(clock),
});
const input = (data: unknown, storage: PluginStorageDeclaration): readonly SqlValue[] => [
  sqlValue(JSON.stringify(data)),
  sqlValue(7n),
  sqlValue(JSON.stringify(storage)),
];
const encode = (values: readonly SqlValue[], clock = 1) =>
  withCodecValueReferences(
    field,
    codec.fromSql(
      encodeCodecSqlReferences(field, codec, codec.prepareSql!(values), (value, definition) => ({
        table: definition.targetTable,
        key: String(value),
        birth: "original",
      })),
      undefined,
      version(clock)
    ),
    { "plugin-value": codec }
  );
const project = (value: ReturnType<typeof encode>) =>
  codec.projectSql!(
    decodeCodecSqlReferences(field, codec, codec.toSql(value), ref =>
      sqlValue(
        ["chat_session", "plugin_records"].includes(ref.table) ? ref.key : BigInt(ref.key) + 100n
      )
    )
  );

it("声明引用转换同号实体、任务与材料地址，普通数字和未声明对象保持原义", () => {
  const data = {
    questionId: "7",
    count: 7,
    opaque: { kind: "card", id: "7" },
    refs: [
      { kind: "card", id: "7", label: "保留附加属性" },
      { kind: "article", id: "7" },
      { kind: "todo", id: "document:7:90:task-a@2026-12-04" },
      { kind: "event", id: "7:90@2026-12-04" },
      { kind: "material", id: "pdf-annotation:7" },
      { kind: "chat-session", id: "session-a" },
    ],
  };
  const value = encode(
    input(data, {
      references: [
        { path: ["questionId"], kind: "plugin-entity" },
        { path: ["refs", "*"], kind: "entity" },
      ],
    })
  );
  const [sql] = project(value);
  if (sql?.kind !== "text") throw new Error("missing plugin projection");
  expect(JSON.parse(sql.value)).toEqual({
    ...data,
    questionId: "107",
    refs: [
      { kind: "card", id: "107", label: "保留附加属性" },
      { kind: "article", id: "107" },
      { kind: "todo", id: "document:107:90:task-a@2026-12-04" },
      { kind: "event", id: "107:90@2026-12-04" },
      { kind: "material", id: "pdf-annotation:107" },
      { kind: "chat-session", id: "session-a" },
    ],
  });
  expect(codec.references!(value).every(reference => reference.required === false)).toBe(true);
});

it("未声明的旧原文本逐字保留，声明资源必须可移植，载荷与声明整体竞争", () => {
  const original = "not-json\0原始材料 9007199254740993";
  const value = encode([sqlValue(original), sqlValue(9007199254740993n), sqlValue("{}")]);
  expect(project(value).slice(0, 2)).toEqual([sqlValue(original), sqlValue(9007199254740993n)]);
  const root = "c".repeat(64);
  const a = encode(
    input(
      { audio: { url: `tau-resource:${root}` } },
      { resources: [{ path: "audio.url", kind: "audio" }] }
    )
  );
  expect(
    codec.references!(a).some(
      reference => reference.target.table === "resource_blobs" && reference.required
    )
  ).toBe(true);
  const b = encode(input({ changed: true }, {}), 2);
  const merged = codec.merge(a, b);
  expect(project(merged)).toEqual(project(b));
  expect(canonicalJson(codec.merge(b, a))).toBe(canonicalJson(merged));
  expect(() =>
    encode(
      input(
        { audio: { url: "/private/old.wav" } },
        { resources: [{ path: "audio.url", kind: "audio" }] }
      )
    )
  ).toThrow("资源尚未保全");
});

it("伪造槽位或跨类型身份不能绕过作者的存储声明", () => {
  const values = codec.prepareSql!(
    input({ ref: { kind: "card", id: "7" } }, { references: [{ path: ["ref"], kind: "entity" }] })
  );
  const encoded = [
    ...encodeCodecSqlReferences(field, codec, values, (_id, definition) => ({
      table: definition.targetTable,
      key: "7",
      birth: "life",
    })),
  ];
  if (encoded[0]?.kind !== "text") throw new Error("missing plugin payload");
  const body = JSON.parse(encoded[0].value);
  body.addresses[0].id.$tauRef.table = "articles";
  encoded[0] = sqlValue(JSON.stringify(body));
  expect(() => codec.fromSql(encoded, undefined, version(1))).toThrow("引用目标与声明不一致");
});

it("引用必须指向原出生对象，资源声明不能与引用争用同一槽位", () => {
  const values = input({ ref: "7:90" }, { references: [{ path: ["ref"], kind: "content" }] }),
    row = Object.fromEntries(field.columns.map((column, index) => [column, values[index]!]));
  expect(() => codec.rowValidation!.validate(row, () => ({ create_time: sqlValue(91n) }))).toThrow(
    "出生证明与目标不符"
  );
  codec.rowValidation!.validate(row, () => ({ create_time: sqlValue(90n) }));
  expect(() =>
    encode(
      input(
        { ref: { kind: "card", id: "7" } },
        {
          references: [{ path: ["ref"], kind: "entity" }],
          resources: [{ path: "ref.cover", kind: "image" }],
        }
      )
    )
  ).toThrow("引用与资源路径重叠");
});
