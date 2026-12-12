// 长图导出的纸张主题与留白偏好（仅影响导出画布，不改动全局 App 主题）。

import type { CSSProperties } from "react";

export type ExportPaperThemeId = "paper" | "clean" | "matcha" | "night";
export type ExportPaddingId = "sm" | "md" | "lg";

export interface ExportPaperTheme {
  id: ExportPaperThemeId;
  mode: "light" | "dark";
  themeFamily: "paper" | "matcha";
  labelKey: "image.theme.paper" | "image.theme.clean" | "image.theme.matcha" | "image.theme.night";
  swatch: string;
  outerBg: string;
  cardBg: string;
  borderColor: string;
  ink1: string;
  ink2: string;
  ink3: string;
  accent: string;
  cardVars: CSSProperties;
}

export const EXPORT_PAPER_THEMES: readonly ExportPaperTheme[] = [
  {
    id: "paper",
    mode: "light",
    themeFamily: "paper",
    labelKey: "image.theme.paper",
    swatch: "#F5F0E6",
    outerBg: "#ECE5D7",
    cardBg: "#FCF9F2",
    borderColor: "rgba(94, 77, 54, 0.12)",
    ink1: "#2A241E",
    ink2: "#5F554B",
    ink3: "#8E8377",
    accent: "#B85D38",
    cardVars: {
      "--tau-bg-surface": "#FCF9F2",
      "--tau-bg-page": "#F3EDE1",
      "--tau-ink-1": "#2A241E",
      "--tau-ink-2": "#5F554B",
      "--tau-ink-3": "#8E8377",
      "--tau-line-1": "rgba(94, 77, 54, 0.14)",
      "--tau-line-2": "rgba(94, 77, 54, 0.08)",
      "--tau-accent": "#B85D38",
    } as CSSProperties,
  },
  {
    id: "clean",
    mode: "light",
    themeFamily: "paper",
    labelKey: "image.theme.clean",
    swatch: "#FFFFFF",
    outerBg: "#F1F2F4",
    cardBg: "#FFFFFF",
    borderColor: "rgba(24, 24, 27, 0.08)",
    ink1: "#18181B",
    ink2: "#52525B",
    ink3: "#8A8A93",
    accent: "#C25B35",
    cardVars: {
      "--tau-bg-surface": "#FFFFFF",
      "--tau-bg-page": "#F4F4F5",
      "--tau-ink-1": "#18181B",
      "--tau-ink-2": "#52525B",
      "--tau-ink-3": "#8A8A93",
      "--tau-line-1": "rgba(24, 24, 27, 0.12)",
      "--tau-line-2": "rgba(24, 24, 27, 0.06)",
      "--tau-accent": "#C25B35",
    } as CSSProperties,
  },
  {
    id: "matcha",
    mode: "light",
    themeFamily: "matcha",
    labelKey: "image.theme.matcha",
    swatch: "#E9F0E6",
    outerBg: "#DCE6D8",
    cardBg: "#F5F9F3",
    borderColor: "rgba(44, 74, 48, 0.12)",
    ink1: "#1E2B21",
    ink2: "#4A5F4E",
    ink3: "#768B7A",
    accent: "#3F7A52",
    cardVars: {
      "--tau-bg-surface": "#F5F9F3",
      "--tau-bg-page": "#E7EFE3",
      "--tau-ink-1": "#1E2B21",
      "--tau-ink-2": "#4A5F4E",
      "--tau-ink-3": "#768B7A",
      "--tau-line-1": "rgba(44, 74, 48, 0.14)",
      "--tau-line-2": "rgba(44, 74, 48, 0.08)",
      "--tau-accent": "#3F7A52",
    } as CSSProperties,
  },
  {
    id: "night",
    mode: "dark",
    themeFamily: "paper",
    labelKey: "image.theme.night",
    swatch: "#1F2024",
    outerBg: "#151619",
    cardBg: "#1F2024",
    borderColor: "rgba(255, 255, 255, 0.09)",
    ink1: "#F2EFE9",
    ink2: "#B9B4AC",
    ink3: "#7F7B74",
    accent: "#E08B63",
    cardVars: {
      "--tau-bg-surface": "#1F2024",
      "--tau-bg-page": "#292B30",
      "--tau-ink-1": "#F2EFE9",
      "--tau-ink-2": "#B9B4AC",
      "--tau-ink-3": "#7F7B74",
      "--tau-line-1": "rgba(255, 255, 255, 0.12)",
      "--tau-line-2": "rgba(255, 255, 255, 0.07)",
      "--tau-accent": "#E08B63",
    } as CSSProperties,
  },
];

export const EXPORT_PADDINGS: Record<
  ExportPaddingId,
  {
    outer: number;
    innerX: number;
    innerY: number;
    labelKey: "image.padding.sm" | "image.padding.md" | "image.padding.lg";
  }
> = {
  sm: { outer: 14, innerX: 18, innerY: 18, labelKey: "image.padding.sm" },
  md: { outer: 22, innerX: 24, innerY: 26, labelKey: "image.padding.md" },
  lg: { outer: 30, innerX: 28, innerY: 32, labelKey: "image.padding.lg" },
};

export interface ImageExportPreferences {
  theme: ExportPaperThemeId;
  padding: ExportPaddingId;
  showTitle: boolean;
  showDate: boolean;
  showSignature: boolean;
}

const DEFAULT_PREFS: ImageExportPreferences = {
  theme: "paper",
  padding: "md",
  showTitle: true,
  showDate: true,
  showSignature: true,
};

const STORAGE_KEY = "tau-mobile-image-export-prefs";

export function loadImageExportPreferences(): ImageExportPreferences {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<ImageExportPreferences>;
    const theme = EXPORT_PAPER_THEMES.some(item => item.id === parsed.theme)
      ? (parsed.theme as ExportPaperThemeId)
      : DEFAULT_PREFS.theme;
    const padding =
      parsed.padding === "sm" || parsed.padding === "md" || parsed.padding === "lg"
        ? parsed.padding
        : DEFAULT_PREFS.padding;
    return {
      theme,
      padding,
      showTitle: typeof parsed.showTitle === "boolean" ? parsed.showTitle : DEFAULT_PREFS.showTitle,
      showDate: typeof parsed.showDate === "boolean" ? parsed.showDate : DEFAULT_PREFS.showDate,
      showSignature:
        typeof parsed.showSignature === "boolean"
          ? parsed.showSignature
          : DEFAULT_PREFS.showSignature,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function saveImageExportPreferences(prefs: ImageExportPreferences): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 存储配额受限时静默降级
  }
}
