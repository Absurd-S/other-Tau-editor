import type { CardListSort } from "../../types";

const STORAGE_KEY = "tau-mobile-card-sort";
const VALID_SORTS: ReadonlySet<CardListSort> = new Set(["created", "updated", "words", "links"]);

function readMap(): Record<string, CardListSort> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const result: Record<string, CardListSort> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && VALID_SORTS.has(value as CardListSort)) {
        result[key] = value as CardListSort;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function loadCardSort(database: string): CardListSort {
  if (!database) return "created";
  return readMap()[database] ?? "created";
}

export function saveCardSort(database: string, sort: CardListSort): void {
  if (!database || typeof window === "undefined") return;
  try {
    const map = readMap();
    map[database] = sort;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // localStorage 不可用时静默降级为会话内排序
  }
}
