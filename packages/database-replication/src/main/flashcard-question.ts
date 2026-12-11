import {
  inlineDocumentFieldsReplicaCodec,
  inlineDocumentReferences,
} from "@tau/collaboration/replication";
import { flashcardSourceReferences } from "@tau/db-schema/schema/main/50_learning.replication.ts";
import {
  normalizeJsonSql,
  readObject,
  type ReplicaValueCodec,
  type SqlValue,
} from "@tau/db-schema/replication";

const base = inlineDocumentFieldsReplicaCodec(7, [
  [1, 2],
  [3, 4],
]);
function richReferences(values: readonly SqlValue[]) {
  const column = values[5];
  if (column?.kind === "null") return [];
  if (column?.kind !== "text") throw new Error("闪卡答案数据不是文本");
  const data = readObject(JSON.parse(column.value));
  return (["answerRich", "explanationRich"] as const).flatMap(field => {
    if (data[field] === undefined) return [];
    return inlineDocumentReferences({ content: data[field], contracts: data[field + "Contracts"] });
  });
}
export const flashcardQuestionCodec: ReplicaValueCodec = {
  ...base,
  sqlReferences: () => [{ column: 5, definitions: flashcardSourceReferences }],
  references(value) {
    return [...(base.references?.(value) ?? []), ...richReferences(base.toSql(value))];
  },
  normalizeSql(values) {
    richReferences(values);
    return (base.normalizeSql?.(values) ?? values).map((value, index) =>
      index === 5 ? normalizeJsonSql(value) : value
    );
  },
};
