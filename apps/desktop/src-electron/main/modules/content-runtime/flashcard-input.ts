import type Database from "better-sqlite3";
import type { Descendant } from "slate";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import type { CreateFlashcardInput, UpdateFlashcardInput } from "@/types";
import {
  readLegacyInlineDocument,
  prepareInlineDocumentMaterial,
} from "@tau/database-replication/main/inline-documents";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { inlineDocumentPreparation } from "./inline-input";
import { prepareReplicaContentInput } from "./resource-input";
import {
  replicaDatabasePhysicalConnection,
  replicaDatabaseProfile,
} from "../database-replication/managed";
import databaseModule from "../database";

type Input = CreateFlashcardInput | UpdateFlashcardInput;
const fields = ["prompt", "detail"] as const;
const witness = (db: Database.Database, id: number) =>
  db
    .prepare(
      "SELECT prompt,prompt_contracts,detail,detail_contracts,CAST(create_time AS TEXT) AS birth FROM flashcards WHERE id=?"
    )
    .get(id) as { prompt_contracts: string; detail_contracts: string } | undefined;

export async function prepareReplicaFlashcardInput<T extends Input>(
  db: Database.Database,
  input: T,
  force = false,
  checkScope: () => void = () => undefined
): Promise<T> {
  if (
    !force &&
    !replicaDatabaseProfile(db)
      ?.tables.find(table => table.name === "flashcards")
      ?.fields.some(field => field.codec === "flashcard-question@1")
  )
    return input;
  if (db.inTransaction) throw new Error("闪卡内联正文准备不能持有业务写锁");
  const physical = replicaDatabasePhysicalConnection(db);
  const name = [...databaseModule.databases].find(
    ([, connection]) => replicaDatabasePhysicalConnection(connection) === physical
  )?.[0];
  if (!name) throw new Error("闪卡所属资料库未连接");
  const id = "id" in input ? input.id : undefined;
  const before = id === undefined ? undefined : witness(db, id);
  const check = () => {
    checkScope();
    const current = databaseModule.getDatabase(name);
    if (
      !db.open ||
      !current ||
      replicaDatabasePhysicalConnection(current) !== physical ||
      (id !== undefined && JSON.stringify(witness(db, id)) !== JSON.stringify(before))
    )
      throw new Error("闪卡准备期间原行或资料库已变化，请重试");
  };
  check();
  const result = structuredClone(input);
  for (const field of fields) {
    const content = input[field] ?? (id === undefined && field === "detail" ? [] : undefined);
    if (content === undefined) continue;
    const property = field === "prompt" ? "promptContracts" : "detailContracts";
    const column = field === "prompt" ? "prompt_contracts" : "detail_contracts";
    const prepared = await prepareInlineDocumentMaterial(
      {
        content,
        contracts:
          input[property] ??
          (before ? (JSON.parse(before[column]) as ContentContractDictionary) : undefined),
      },
      inlineDocumentPreparation(db, check)
    );
    Object.assign(result, {
      [field]: prepared.content as Descendant[],
      [property]: prepared.contracts,
    });
  }
  if (input.references)
    result.references = await Promise.all(
      input.references.map(async reference => {
        if (reference.refType !== "custom" || !reference.customContent) return reference;
        const prepared = await prepareReplicaContentInput(
          db,
          { content: reference.customContent, contracts: reference.contracts },
          check
        );
        return { ...reference, customContent: prepared.content, contracts: prepared.contracts };
      })
    );
  check();
  return result;
}

export async function prepareLegacyFlashcardText(
  db: Database.Database,
  source: string,
  check: () => void
) {
  const archive = new RecoveryRowStore(db, source, new Set(["flashcards"]));
  let after = 0n;
  while (true) {
    const rows = db
      .prepare(
        "SELECT id,prompt,prompt_contracts,detail,detail_contracts FROM flashcards WHERE id>? ORDER BY id LIMIT 64"
      )
      .safeIntegers(true)
      .all(after) as {
      id: bigint;
      prompt: string;
      prompt_contracts: string;
      detail: string;
      detail_contracts: string;
    }[];
    if (!rows.length) return;
    for (const row of rows) {
      check();
      if (row.id > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error("闪卡编号超过业务安全范围，原件保留");
      const prepared = await prepareReplicaFlashcardInput(
        db,
        {
          id: Number(row.id),
          prompt: readLegacyInlineDocument(row.prompt) as Descendant[],
          detail: readLegacyInlineDocument(row.detail) as Descendant[],
          promptContracts: JSON.parse(row.prompt_contracts),
          detailContracts: JSON.parse(row.detail_contracts),
        },
        true,
        check
      );
      const values = [
        JSON.stringify(prepared.prompt),
        JSON.stringify(prepared.promptContracts),
        JSON.stringify(prepared.detail),
        JSON.stringify(prepared.detailContracts),
      ];
      if (
        values.every(
          (value, index) =>
            value === [row.prompt, row.prompt_contracts, row.detail, row.detail_contracts][index]
        )
      ) {
        after = row.id;
        continue;
      }
      db.transaction(() => {
        check();
        const current = db
          .prepare(
            "SELECT prompt,prompt_contracts,detail,detail_contracts FROM flashcards WHERE id=?"
          )
          .get(row.id);
        if (
          JSON.stringify(current) !==
          JSON.stringify({
            prompt: row.prompt,
            prompt_contracts: row.prompt_contracts,
            detail: row.detail,
            detail_contracts: row.detail_contracts,
          })
        )
          throw new Error("旧闪卡准备期间原行已变化，原件保留");
        archive.capture(
          { table: "flashcards", key: [row.id] },
          "legacy-inline-flashcard",
          `flashcards:${row.id}`
        );
        db.prepare(
          "UPDATE flashcards SET prompt=?,prompt_contracts=?,detail=?,detail_contracts=? WHERE id=?"
        ).run(...values, row.id);
      })();
      after = row.id;
    }
  }
}
