import entityTables from "./content-entity-tables.json";

export const CONTENT_ENTITY_TABLES = Object.freeze(entityTables);
export type ContentEntityKind = keyof typeof CONTENT_ENTITY_TABLES;
export const CONTENT_ENTITY_KINDS: readonly ContentEntityKind[] = Object.freeze(
  Object.keys(CONTENT_ENTITY_TABLES) as ContentEntityKind[]
);
export const TABLE_CONTENT_LINK_TARGETS = {
  card: CONTENT_ENTITY_TABLES.card,
  article: CONTENT_ENTITY_TABLES.article,
  project_item: CONTENT_ENTITY_TABLES["project-item"],
  white_board: CONTENT_ENTITY_TABLES.whiteboard,
  pdf: CONTENT_ENTITY_TABLES.pdf,
  "diary-moment": CONTENT_ENTITY_TABLES["diary-moment"],
} as const;

export interface ContentEntityReference {
  sourceId: string;
  kind: ContentEntityKind;
  entityId: string;
}
export type ContentEntityTarget = number | ContentEntityReference;
export interface ContentEntityRelation {
  nodeId: string;
  slot: string;
  target: ContentEntityReference;
}
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);
export function isContentEntityReference(value: unknown): value is ContentEntityReference {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as ContentEntityReference;
  return id(ref.sourceId) && id(ref.entityId) && CONTENT_ENTITY_KINDS.includes(ref.kind);
}

/** 内置引用节点的归属约束；不能仅凭同名插件类型认领实体槽。 */
export const CONTENT_ENTITY_NODE_CONTRACTS: Readonly<
  Record<string, { owner: string; kind: ContentEntityKind }>
> = Object.freeze({
  whiteboard: { owner: "host.whiteboard", kind: "whiteboard-content" },
  database: { owner: "host.database", kind: "data-table" },
  "project-card-list": { owner: "host.project-card-list", kind: "project-item" },
});

/** 内置节点的可选引用槽：字段有效时登记关系（只供统计与提示，不计持有），缺失或无效时不登记。 */
export const CONTENT_ENTITY_OPTIONAL_SLOTS: Readonly<
  Record<
    string,
    { owner: string; kinds: readonly ContentEntityKind[]; field: string; slot: string }
  >
> = Object.freeze({
  // 时间戳与截图的来源：视频笔记或音频笔记共用同一节点与关系槽
  "video-timestamp": {
    owner: "host.video-timestamp",
    kinds: ["video-note", "audio-note"],
    field: "source",
    slot: "videoSource",
  },
  "video-screenshot": {
    owner: "host.video-screenshot",
    kinds: ["video-note"],
    field: "source",
    slot: "videoSource",
  },
});

/** 视频引用的关系槽名：回收闭包不沿它追溯依赖 */
export const VIDEO_SOURCE_RELATION_SLOT = "videoSource";

/** 正文属性中的弱身份只参与依赖发现，不持有业务对象。 */
export const CONTENT_ENTITY_METADATA_SLOTS: Readonly<
  Record<string, { owner: string; path: readonly string[]; kind: ContentEntityKind }>
> = Object.freeze({
  "check-list-item": {
    owner: "tau.check-list-item",
    path: ["taskGroup", "reference"],
    kind: "todo-group",
  },
});
export function contentMetadataReference(
  node: unknown,
  owner: string,
  type: string
): ContentEntityReference | undefined {
  const slot = CONTENT_ENTITY_METADATA_SLOTS[type];
  if (!slot || slot.owner !== owner) return;
  const value = slot.path.reduce<unknown>(
    (value, key) =>
      value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined,
    node
  );
  return isContentEntityReference(value) && value.kind === slot.kind ? value : undefined;
}
