import { inlineDocumentPreparation } from "./inline-input";
import type Database from "better-sqlite3";
import type { CreatePdfAnnotation, PdfAnnotation } from "@/types";
import { preparePdfAnnotationMaterial } from "@tau/database-replication/main/pdf-annotations";
import { replicaDatabaseProfile } from "../database-replication/managed";

export async function prepareReplicaAnnotationInput<T extends CreatePdfAnnotation | PdfAnnotation>(
  db: Database.Database,
  input: T,
  check: () => void = () => undefined
): Promise<T> {
  if (!replicaDatabaseProfile(db)?.tables.some(table => table.name === "pdf_annotations"))
    return structuredClone(input);
  const prepared = await preparePdfAnnotationMaterial(input, inlineDocumentPreparation(db, check));
  return { ...structuredClone(input), notes: prepared.notes, areaData: prepared.areaData } as T;
}
