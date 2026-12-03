import type Database from "better-sqlite3";
import type { CreatePdfAnnotation, PdfAnnotation } from "@/types";
import type { Descendant } from "slate";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import {
  preparePdfAnnotationMaterial,
  type PdfAnnotationPreparation,
} from "@tau/database-replication/main/pdf-annotations";
import { prepareReplicaFileForDatabase } from "./file-source-input";
import { replicaDatabaseProfile } from "../database-replication/managed";
import { contentExecutor } from "../../services/content-execution";

export function pdfAnnotationPreparation(
  db: Database.Database,
  check: () => void
): PdfAnnotationPreparation {
  return {
    check,
    content: async (nodes, contracts) => {
      check();
      const value = await contentExecutor.execute<{
        content: Descendant[];
        contracts: ContentContractDictionary;
      }>({
        operation: "prepare-content",
        input: { nodes: nodes as Descendant[], contracts },
      });
      check();
      return value;
    },
    resource: reference => prepareReplicaFileForDatabase(db, reference, check),
  };
}

export async function prepareReplicaAnnotationInput<T extends CreatePdfAnnotation | PdfAnnotation>(
  db: Database.Database,
  input: T,
  check: () => void = () => undefined
): Promise<T> {
  if (!replicaDatabaseProfile(db)?.tables.some(table => table.name === "pdf_annotations"))
    return structuredClone(input);
  const prepared = await preparePdfAnnotationMaterial(input, pdfAnnotationPreparation(db, check));
  return { ...structuredClone(input), notes: prepared.notes, areaData: prepared.areaData } as T;
}
