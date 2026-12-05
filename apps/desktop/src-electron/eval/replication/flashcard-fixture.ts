import { prepareContentContract } from "@tau/db-schema/content-contracts";
import type { CreateFlashcardInput } from "@/types";
import type Database from "better-sqlite3";
import declarations from "@tau/db-schema/schema/main/50_learning.replication";
import { noteValidationPolicies } from "../../main/modules/database-replication/content-validation";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import type { ReplicationProfile } from "@tau/db-schema/replication";
import { completeProjectReferences } from "./content-resource-fixture";

export function flashcardPolicies(db: Database.Database) {
  const policies = noteValidationPolicies(readReplicationCatalog(db), false, true);
  for (const name of [
    "flashcard_decks",
    "flashcards",
    "flashcard_reviews",
    "flashcard_references",
  ] as const)
    policies[name] = declarations[name].policy;
  completeProjectReferences(policies, readReplicationCatalog(db), ["flashcards"]);
  return policies;
}
export function flashcardProjection(db: Database.Database, profile: ReplicationProfile) {
  const create = mainReplicaStoreOptions(flashcardPolicies(db), {
    content: contentReplicaProjection,
  }).projector;
  if (!create) throw new Error("闪卡存储未装配读取投影");
  return create(db, profile);
}

export async function prepareFlashcardQuestion(
  text: string
): Promise<
  Pick<CreateFlashcardInput, "prompt" | "promptContracts" | "detail" | "detailContracts">
> {
  const paragraph = await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
  });
  return {
    prompt: [
      {
        type: "paragraph",
        collabId: `paragraph-${text}`,
        tauContract: paragraph.id,
        children: [{ type: "formatted", text }],
      },
    ] as unknown as import("slate").Descendant[],
    promptContracts: { [paragraph.id]: paragraph.contract },
    detail: [],
    detailContracts: {},
  };
}
