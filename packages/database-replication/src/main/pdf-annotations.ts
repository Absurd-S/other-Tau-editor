import { mapContractDocumentResources, type ContentNode } from "@tau/collaboration";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { readObject, sqlValue } from "@tau/db-schema/replication";
import { inspectStoredContent } from "./content-document";
import { validateContentContractsSync } from "./content-contracts";

function normalizeMaterial(codec: string, value: unknown) {
  const normalize = standardReplicaCodecs[codec].normalizeSql;
  if (!normalize) throw new Error("PDF 存储类型缺少准入校验");
  normalize([sqlValue(JSON.stringify(value))]);
}

export interface PdfAnnotationPreparation {
  content(
    nodes: readonly unknown[],
    contracts?: ContentContractDictionary
  ): Promise<{
    content: readonly unknown[];
    contracts: ContentContractDictionary;
  }>;
  resource(reference: string): Promise<string>;
  check(): void;
}

/** 旧资料和实际写入口共用节点契约及资源准备，转换失败不改变原行。 */
export async function preparePdfAnnotationMaterial(
  input: { notes: unknown; areaData?: unknown },
  access: PdfAnnotationPreparation
) {
  const value = structuredClone(input);
  if (!Array.isArray(value.notes)) throw new Error("PDF 批注笔记不是列表");
  const notes: Record<string, unknown>[] = [];
  for (const entry of value.notes) {
    access.check();
    const note = readObject(entry);
    if (!Array.isArray(note.note)) throw new Error("PDF 批注笔记缺少正文");
    let prepared;
    try {
      const contracts = validateContentContractsSync(note.contracts);
      inspectStoredContent(note.note as ContentNode[], contracts);
      prepared = { content: note.note, contracts };
    } catch {
      prepared = await access.content(
        note.note,
        note.contracts as ContentContractDictionary | undefined
      );
    }
    access.check();
    const mapped = await mapContractDocumentResources(
      {
        title: "",
        bannerBg: "",
        bannerPosition: "center",
        content: prepared.content as ContentNode[],
      },
      prepared.contracts,
      async reference => {
        access.check();
        const result = await access.resource(reference);
        access.check();
        return result;
      }
    );
    notes.push({ ...note, note: mapped.content, contracts: prepared.contracts });
  }
  normalizeMaterial("inline-notes@1", notes);
  let areaData: Record<string, unknown> | undefined;
  if (value.areaData != null) {
    areaData = readObject(value.areaData);
    if (areaData.captureUrl) {
      if (typeof areaData.captureUrl !== "string") throw new Error("PDF 截图来源无效");
      areaData.captureUrl = await access.resource(areaData.captureUrl);
    }
    normalizeMaterial("area-capture@1", areaData);
  }
  access.check();
  return { notes, areaData };
}

export interface LegacyPdfAnnotation {
  readonly id: string;
  readonly annotationKey: string | null;
  readonly annotation: string | null;
  readonly notes: string | null;
  readonly areaData: string | null;
  readonly orphan: number;
  readonly invalid: number;
  readonly fingerprint: string;
}
export type PreparedLegacyPdfAnnotation =
  | { reason: "orphan-pdf-annotation" | "invalid-pdf-annotation" }
  | { value: { annotationKey: string; notes: string; areaData: string | null } };

export async function prepareLegacyPdfAnnotation(
  row: LegacyPdfAnnotation,
  source: string,
  access: PdfAnnotationPreparation
): Promise<PreparedLegacyPdfAnnotation> {
  access.check();
  if (row.orphan) return { reason: "orphan-pdf-annotation" };
  let notes: unknown, areaData: unknown;
  try {
    if (row.invalid) throw new Error("SQL storage class");
    const annotation = readObject(JSON.parse(row.annotation ?? "null"));
    if (typeof annotation.id !== "string" || !annotation.id) throw new Error("annotation identity");
    notes = row.notes === null ? [] : JSON.parse(row.notes);
    if (!Array.isArray(notes)) throw new Error("notes");
    const ids = new Set<string>();
    for (const entry of notes) {
      const note = readObject(entry);
      if (typeof note.id !== "string" || !note.id || ids.has(note.id) || !Array.isArray(note.note))
        throw new Error("note identity");
      if (note.contracts !== undefined) validateContentContractsSync(note.contracts);
      const pending = note.note.map(node => ({ node, depth: 0 }));
      let count = 0;
      while (pending.length) {
        const entry = pending.pop();
        if (!entry || entry.depth > 64 || ++count > 500_000) throw new Error("note budget");
        const node = readObject(entry.node);
        if (Array.isArray(node.children)) {
          if (typeof node.type !== "string" || !node.type) throw new Error("node type");
          for (const child of node.children) pending.push({ node: child, depth: entry.depth + 1 });
        } else if (typeof node.text !== "string") throw new Error("node children");
      }
      ids.add(note.id);
    }
    areaData = row.areaData === null ? undefined : readObject(JSON.parse(row.areaData));
    if (row.annotationKey !== null && !row.annotationKey) throw new Error("annotation key");
  } catch {
    return { reason: "invalid-pdf-annotation" };
  }
  const prepared = await preparePdfAnnotationMaterial({ notes, areaData }, access);
  return {
    value: {
      annotationKey: row.annotationKey ?? `legacy-pdf-annotation:${source}:${row.id}`,
      notes: JSON.stringify(prepared.notes),
      areaData: prepared.areaData ? JSON.stringify(prepared.areaData) : null,
    },
  };
}
