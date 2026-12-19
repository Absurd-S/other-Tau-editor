import { notifyWalkPrefsChanged } from "@tau/shared/src/hooks/useWalkKinds";
import type { WalkBias, WalkRefKind } from "../../services/tauri";

export const ALL_WALK_KINDS: readonly WalkRefKind[] = [
  "card",
  "article",
  "diary-moment",
  "project-item",
  "pdf-annotation",
];

export interface WalkPrefs {
  kinds: WalkRefKind[];
  bias: WalkBias;
}

const STORAGE_KEY = "tau:mobile:walk-prefs:v1";

export const DEFAULT_WALK_PREFS: WalkPrefs = {
  kinds: [...ALL_WALK_KINDS],
  bias: "stale",
};

const VALID_KINDS = new Set<string>(ALL_WALK_KINDS);
const VALID_BIASES = new Set<string>(["stale", "on-this-day", "random"]);

export function loadWalkPrefs(): WalkPrefs {
  if (typeof window === "undefined") return { ...DEFAULT_WALK_PREFS };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WALK_PREFS };
    const parsed = JSON.parse(raw) as Partial<WalkPrefs>;
    const kinds = Array.isArray(parsed.kinds)
      ? parsed.kinds.filter((k): k is WalkRefKind => typeof k === "string" && VALID_KINDS.has(k))
      : [];
    const bias =
      typeof parsed.bias === "string" && VALID_BIASES.has(parsed.bias)
        ? (parsed.bias as WalkBias)
        : DEFAULT_WALK_PREFS.bias;
    return {
      kinds: kinds.length > 0 ? kinds : [...ALL_WALK_KINDS],
      bias,
    };
  } catch {
    return { ...DEFAULT_WALK_PREFS };
  }
}

export function saveWalkPrefs(prefs: WalkPrefs): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  notifyWalkPrefsChanged();
}

export function walkRefKey(ref: { kind: WalkRefKind; id: number }): string {
  return `${ref.kind}:${ref.id}`;
}

export function parseWalkRefKey(raw: string | undefined): { kind: WalkRefKind; id: number } | null {
  if (!raw) return null;
  const colon = raw.indexOf(":");
  if (colon <= 0) return null;
  const kind = raw.slice(0, colon);
  const id = Number(raw.slice(colon + 1));
  if (!VALID_KINDS.has(kind) || !Number.isSafeInteger(id) || id <= 0) return null;
  return { kind: kind as WalkRefKind, id };
}
