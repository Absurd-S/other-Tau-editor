import { inlineDocumentPreparation } from "./inline-input";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { canonicalJson } from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { preparePdfAnnotationMaterial } from "@tau/database-replication/main/pdf-annotations";
import { replicaDatabaseProfile } from "../database-replication/managed";

export async function prepareReplicaAnnotationInput<
  T extends { notes: unknown; areaData?: unknown },
>(
  db: Database.Database,
  input: T,
  check: () => void = () => undefined,
  table = "pdf_annotations"
): Promise<T> {
  if (!replicaDatabaseProfile(db)?.tables.some(item => item.name === table))
    return structuredClone(input);
  const prepared = await preparePdfAnnotationMaterial(input, inlineDocumentPreparation(db, check));
  return { ...structuredClone(input), notes: prepared.notes, areaData: prepared.areaData } as T;
}

export async function prepareLegacyEbookAnnotations(
  db: Database.Database,
  source: string,
  check: () => void
) {
  const archive = new RecoveryRowStore(db, source, new Set(["ebook_annotations"]));
  let after = 0n;
  while (true) {
    check();
    const page = db
      .prepare("SELECT id,notes FROM ebook_annotations WHERE id>? ORDER BY id LIMIT 16")
      .safeIntegers(true)
      .all(after) as { id: bigint; notes: string }[];
    if (!page.length) return;
    for (const row of page) {
      const key = { table: "ebook_annotations", key: [row.id] };
      const before = archive.fingerprint(key);
      const current = () => {
        check();
        if (archive.fingerprint(key) !== before) throw new Error("电子书批注已变化，原输入保留");
      };
      const prepared = await preparePdfAnnotationMaterial(
        { notes: JSON.parse(row.notes) },
        inlineDocumentPreparation(db, current)
      );
      const notes = canonicalJson(prepared.notes);
      if (notes !== row.notes)
        db.transaction(() => {
          current();
          archive.capture(key, "legacy-ebook-annotation", `ebook_annotations:${row.id}`);
          db.prepare("UPDATE ebook_annotations SET notes=? WHERE id=?").run(notes, row.id);
        })();
      after = row.id;
    }
  }
}
