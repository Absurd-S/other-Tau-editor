import {
  contentInsightSqlReferences,
  knowledgeInsightSqlReferences,
} from "@tau/db-schema/schema/main/10_core.replication";
import { chatSessionOwnerSqlReferences } from "@tau/db-schema/schema/main/20_content.replication";
import { storedFieldModels } from "@tau/database/model";

export * as Y from "yjs";
export { readNodeDocument, collectNodeDocumentResources } from "@tau/collaboration";

export const auditDeclarations = {
  codecs: {
    "chat-owner@1": { ownerDefinition: chatSessionOwnerSqlReferences[0] },
    "content-insights@1": { sqlReferences: contentInsightSqlReferences },
    "knowledge-insights@1": { sqlReferences: knowledgeInsightSqlReferences },
  },
  dataTableModels: Object.fromEntries(
    storedFieldModels.map(model => [
      model.type,
      { contentRefPaths: model.contentRefPaths, valueReferences: model.valueReferences },
    ])
  ),
};
