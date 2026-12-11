import {
  inlineDocumentFieldsReplicaCodec,
  inlineDocumentReferences,
} from "@tau/collaboration/replication";
import {
  flashcardQuestionColumns,
  flashcardSourceReferences,
} from "@tau/db-schema/schema/main/50_learning.replication.ts";
import {
  normalizeJsonSql,
  readObject,
  type ReplicaValueCodec,
  type SqlValue,
} from "@tau/db-schema/replication";

const dataColumn = flashcardQuestionColumns.indexOf("data");
const base = inlineDocumentFieldsReplicaCodec(flashcardQuestionColumns.length, [
  [
    flashcardQuestionColumns.indexOf("prompt"),
    flashcardQuestionColumns.indexOf("prompt_contracts"),
  ],
  [
    flashcardQuestionColumns.indexOf("detail"),
    flashcardQuestionColumns.indexOf("detail_contracts"),
  ],
]);
function richReferences(values: readonly SqlValue[]) {
  const column = values[dataColumn];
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
  sqlReferences: () => [{ column: dataColumn, definitions: flashcardSourceReferences }],
  references(value) {
    return [...(base.references?.(value) ?? []), ...richReferences(base.toSql(value))];
  },
  normalizeSql(values) {
    richReferences(values);
    return (base.normalizeSql?.(values) ?? values).map((value, index) =>
      index === dataColumn ? normalizeJsonSql(value) : value
    );
  },
};
