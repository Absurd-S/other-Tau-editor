import {
  contentInsightSqlReferences,
  knowledgeInsightSqlReferences,
} from "@tau/db-schema/schema/main/10_core.replication";
import { chatSessionOwnerSqlReferences } from "@tau/db-schema/schema/main/20_content.replication";
import {
  flashcardQuestionColumns,
  flashcardSourceReferences,
} from "@tau/db-schema/schema/main/50_learning.replication";
import { storedFieldModels } from "@tau/database/model";
import { PLUGIN_REFERENCE_TABLES } from "@tau/db-schema/plugin-storage";
import { mainReplicationSources } from "@tau/db-schema/src/main-replication-sources.generated";
import type { MainReplicationSource } from "@tau/db-schema/main-replication";
import {
  CONTENT_ENTITY_NODE_CONTRACTS,
  CONTENT_ENTITY_METADATA_SLOTS,
} from "@tau/db-schema/content-identities";
import { NODE_DOCUMENT_VERSION, WHITEBOARD_DOCUMENT_VERSION } from "@tau/collaboration";
export {
  compileReplicationProfile,
  canonicalReplicationTable,
  canonicalJson,
} from "@tau/db-schema/replication";
export { decodeReplicaProfileMaterial } from "@tau/database-replication/schema-history";

export * as Y from "yjs";
export { readNodeDocument, collectNodeDocumentResources } from "@tau/collaboration";

export const auditDeclarations = {
  pluginReferenceTables: PLUGIN_REFERENCE_TABLES,
  localScopes: Object.fromEntries(
    (mainReplicationSources as readonly MainReplicationSource[]).flatMap(source =>
      Object.entries(source.tables).flatMap(([name, rule]) =>
        rule.localScope ? [[name, rule.localScope]] : []
      )
    )
  ),
  contentEntityContracts: CONTENT_ENTITY_NODE_CONTRACTS,
  contentMetadataSlots: CONTENT_ENTITY_METADATA_SLOTS,
  documentVersions: { node: NODE_DOCUMENT_VERSION, whiteboard: WHITEBOARD_DOCUMENT_VERSION },
  codecs: {
    "chat-owner@1": { ownerDefinition: chatSessionOwnerSqlReferences[0] },
    "content-insights@1": { sqlReferences: contentInsightSqlReferences },
    "knowledge-insights@1": { sqlReferences: knowledgeInsightSqlReferences },
    "flashcard-question@1": {
      sqlReferences: [
        {
          column: flashcardQuestionColumns.indexOf("data"),
          definitions: flashcardSourceReferences,
        },
      ],
    },
  },
  dataTableModels: Object.fromEntries(
    storedFieldModels.map(model => [
      model.type,
      {
        contentRefPaths: model.contentRefPaths,
        valueReferences: model.valueReferences,
        resources: model.resources,
      },
    ])
  ),
};
