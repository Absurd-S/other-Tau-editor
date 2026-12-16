import { parse as parseYaml } from "yaml";
import { validDiaryDate, type ImportMetadata } from "@tau/content-import";

export function frontmatterDate(date?: string): ImportMetadata | undefined {
  if (!date || date.length > 128) return;
  const metadata: ImportMetadata = { properties: { date } };
  if (
    /^\d{4}-\d{2}-\d{2}[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(
      date
    ) &&
    validDiaryDate(date.slice(0, 10))
  ) {
    const time = Date.parse(date.replace(" ", "T"));
    if (Number.isFinite(time)) metadata.createdAt = time;
  }
  return metadata;
}

export function readFrontmatter(
  markdown: string,
  source?: string
): { tags: string[]; title?: string; date?: string } {
  const match = markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { tags: [] };
  try {
    const value: unknown = parseYaml(match[1]);
    if (!value || typeof value !== "object" || Array.isArray(value)) return { tags: [] };
    const meta = value as Record<string, unknown>;
    const raw = meta.tags ?? meta.tag;
    const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，\s]+/) : [];
    return {
      tags: [...new Set(list.map(tag => String(tag).trim().replace(/^#/, "")).filter(Boolean))],
      date: typeof meta.date === "string" ? meta.date.trim() : undefined,
      title: typeof meta.title === "string" ? meta.title.trim() || undefined : undefined,
    };
  } catch (error) {
    console.warn(
      "[transfer] frontmatter 解析失败",
      { source },
      error instanceof Error ? error.message.split("\n")[0] : String(error)
    );
    return { tags: [] };
  }
}
