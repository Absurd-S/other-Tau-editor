import type Database from "better-sqlite3";
import type { CreatePdfAnnotation, PdfAnnotation } from "@/types";
import { mapContractDocumentResources, type ContentNode } from "@tau/collaboration";
import { prepareReplicaContentInput } from "./resource-input";
import { prepareReplicaFileInput } from "./file-source-input";
import { replicaDatabaseProfile } from "../database-replication/managed";

export async function prepareReplicaAnnotationInput<T extends CreatePdfAnnotation | PdfAnnotation>(
  db: Database.Database,
  input: T,
  check: () => void = () => undefined
): Promise<T> {
  const value = structuredClone(input);
  if (!replicaDatabaseProfile(db)?.tables.some(table => table.name === "pdf_annotations"))
    return value;
  value.notes = await Promise.all(
    value.notes.map(async note => {
      const prepared = await prepareReplicaContentInput(
        db,
        { content: note.note, contracts: note.contracts },
        check
      );
      if (!prepared.contracts) throw new Error("批注笔记契约尚未准备");
      const mapped = await mapContractDocumentResources(
        {
          title: "",
          bannerBg: "",
          bannerPosition: "center",
          content: prepared.content as ContentNode[],
        },
        prepared.contracts,
        reference => prepareReplicaFileInput(db, "pdf_annotations", reference, check)
      );
      return { ...note, note: mapped.content as typeof note.note, contracts: prepared.contracts };
    })
  );
  if (value.areaData?.captureUrl)
    value.areaData.captureUrl = await prepareReplicaFileInput(
      db,
      "pdf_annotations",
      value.areaData.captureUrl,
      check
    );
  check();
  return value;
}
