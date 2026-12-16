import type { ImportMetadata } from "./types.ts";

export function validDiaryDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

const pad = (value: number) => String(value).padStart(2, "0");

function leadingDate(value: string) {
  const match = value
    .trim()
    .match(/^(?:(\d{4})([-_.])(\d{1,2})\2(\d{1,2})|(\d{4})年(\d{1,2})月(\d{1,2})日)(?!\d)/);
  if (!match) return;
  const date =
    (match[1] ?? match[5]) +
    "-" +
    pad(Number(match[3] ?? match[6])) +
    "-" +
    pad(Number(match[4] ?? match[7]));
  return { date, length: match[0].length };
}

export function isDateTitle(title: string) {
  const match = leadingDate(title);
  return !!match && validDiaryDate(match.date) && match.length === title.trim().length;
}

export function resolveDiaryDate(path: string, title: string, metadata?: ImportMetadata) {
  const declared = metadata?.properties?.date;
  const file = path.split("/").pop() ?? "";
  // 多篇共用一个导出文件时，不能把容器文件名当成每篇的日期。
  const candidate =
    (typeof declared === "string" ? leadingDate(declared) : undefined) ??
    (!file.includes("#") ? leadingDate(file) : undefined) ??
    leadingDate(title);
  if (candidate) return validDiaryDate(candidate.date) ? candidate.date : undefined;
  if (metadata?.createdAt === undefined) return;
  const time = new Date(metadata.createdAt);
  const day = [time.getFullYear(), pad(time.getMonth() + 1), pad(time.getDate())].join("-");
  return validDiaryDate(day) ? day : undefined;
}
