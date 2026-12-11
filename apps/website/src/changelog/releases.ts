/**
 * 更新日志的数据：桌面端与手机端的发布说明（apps/<端>/release-notes/<版本号>.md），按版本从新到旧排列。
 * 纯函数，不依赖 Vite，便于单测。
 */
export type ReleasePlatform = "desktop" | "mobile";

export type ReleaseSectionKind = "feat" | "imp" | "fix" | "plugin" | "notice" | "other";

export interface ReleaseSectionSummary {
  kind: ReleaseSectionKind;
  title: string;
  count: number;
}

export interface ReleaseNote {
  version: string;
  /** 正文 Markdown，标题已整体降一级（版本号是页面主标题） */
  markdown: string;
  /** 本版包含的二级小节与顶层条目数，按原文顺序排列 */
  sections: ReleaseSectionSummary[];
  /** 从真实正文提炼出的要点短句，优先取「新功能」 */
  highlights: string[];
  /** 仅来自「新功能 / 新增」小节的要点，供「近期更新亮点总览」使用 */
  featureHighlights: string[];
  /** 是否包含新功能（决定是否属于重大更新而非纯维护更新） */
  hasFeatures: boolean;
  /** 供页内筛选与 ⌘K 搜索使用的纯文本正文 */
  plainText: string;
}

export interface ReleaseHash {
  platform: ReleasePlatform;
  version?: string;
  overview?: boolean;
}

export interface ReleaseSearchHit {
  platform: ReleasePlatform;
  note: ReleaseNote;
  /** 命中正文的摘要片段（带相对高亮区间），按版本号命中时可为空 */
  excerpt: string;
  matchRange?: readonly [number, number];
  versionRange?: readonly [number, number];
}

export const PLATFORMS: readonly { key: ReleasePlatform; label: string; summary: string }[] = [
  { key: "desktop", label: "桌面端", summary: "macOS 与 Windows" },
  { key: "mobile", label: "手机端", summary: "Android" },
];

const VERSION_FILE = /(?:^|\/)(\d+\.\d+\.\d+)\.md$/;

function compareVersionsDesc(a: string, b: string) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const diff = (right[index] ?? 0) - (left[index] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/** 正文从二级标题写起；页面已用一级标题放版本号，正文标题统一降一级，代码块内不动 */
export function demoteHeadings(markdown: string): string {
  let inFence = false;
  return markdown
    .split("\n")
    .map(line => {
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      return !inFence && /^#{1,5} /.test(line) ? `#${line}` : line;
    })
    .join("\n");
}

function classifyHeading(title: string): ReleaseSectionKind {
  if (title === "新功能" || title === "新增") return "feat";
  if (title === "改进" || title === "调整" || title === "变化") return "imp";
  if (title === "修复") return "fix";
  if (title === "面向插件作者") return "plugin";
  if (title === "升级须知" || title === "升级前请先看" || title === "移除的功能") return "notice";
  return "other";
}

/** 去掉 Markdown 粗体、反引号、链接与内嵌 HTML 标签，保留可读纯文本 */
function stripInlineMarkup(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 从一条顶层列表项提取简短可读摘要：优先取开头粗体标题，否则截到首个句读 */
function summarizeBullet(raw: string): string {
  const bold = /^\*\*([^*]+)\*\*/.exec(raw.trim());
  if (bold) {
    const lead = stripInlineMarkup(bold[1])
      .replace(/[：:]+$/, "")
      .trim();
    if (lead) return lead;
  }
  const clean = stripInlineMarkup(raw);
  const firstClause = clean.split(/[。；！？]/)[0]?.trim() ?? clean;
  return firstClause.length > 48 ? `${firstClause.slice(0, 47)}…` : firstClause;
}

const HIGHLIGHT_PRIORITY: readonly ReleaseSectionKind[] = [
  "feat",
  "notice",
  "imp",
  "fix",
  "plugin",
  "other",
];

function parseReleaseMetadata(source: string) {
  let inFence = false;
  const sections: {
    kind: ReleaseSectionKind;
    title: string;
    bullets: string[];
    paragraphs: string[];
  }[] = [];
  let current: (typeof sections)[number] | null = null;
  const orphanParagraphs: string[] = [];
  const plainLines: string[] = [];

  for (const rawLine of source.split("\n")) {
    const line = rawLine.trimEnd();
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2) {
      const title = h2[1].trim();
      current = { kind: classifyHeading(title), title, bullets: [], paragraphs: [] };
      sections.push(current);
      plainLines.push(title);
      continue;
    }

    const topBullet = /^[-*]\s+(.+)$/.exec(line);
    if (topBullet) {
      const text = topBullet[1].trim();
      if (current) current.bullets.push(text);
      else orphanParagraphs.push(text);
      plainLines.push(stripInlineMarkup(text));
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) continue;
    const clean = stripInlineMarkup(trimmed.replace(/^[-*#>]+\s*/, ""));
    if (clean) plainLines.push(clean);
    if (!/^#{1,6}\s/.test(trimmed) && !/^\s+[-*]\s/.test(rawLine)) {
      if (current) current.paragraphs.push(clean);
      else orphanParagraphs.push(clean);
    }
  }

  const sectionSummaries: ReleaseSectionSummary[] = sections.map(section => ({
    kind: section.kind,
    title: section.title,
    count: section.bullets.length || section.paragraphs.length,
  }));

  const byKind = new Map<ReleaseSectionKind, string[]>();
  for (const section of sections) {
    const items = section.bullets.length
      ? section.bullets.map(summarizeBullet)
      : section.paragraphs.map(summarizeBullet);
    const list = byKind.get(section.kind) ?? [];
    list.push(...items.filter(Boolean));
    byKind.set(section.kind, list);
  }

  const highlights: string[] = [];
  for (const kind of HIGHLIGHT_PRIORITY) {
    for (const item of byKind.get(kind) ?? []) {
      if (!highlights.includes(item)) highlights.push(item);
    }
  }
  if (!highlights.length) {
    for (const paragraph of orphanParagraphs) {
      const summary = summarizeBullet(paragraph);
      if (summary) highlights.push(summary);
    }
  }

  const featureHighlights = byKind.get("feat") ?? [];
  return {
    sections: sectionSummaries,
    highlights,
    featureHighlights,
    hasFeatures: sectionSummaries.some(section => section.kind === "feat"),
    plainText: plainLines.join("\n"),
  };
}

/** 文件路径 → 原文；非版本号命名的文件（如 README.md）与空文件跳过 */
export function collectReleaseNotes(files: Record<string, string>): ReleaseNote[] {
  return Object.entries(files)
    .flatMap(([path, source]) => {
      const version = VERSION_FILE.exec(path)?.[1];
      const trimmed = source.trim();
      if (!version || !trimmed) return [];
      const meta = parseReleaseMetadata(trimmed);
      return [{ version, markdown: demoteHeadings(trimmed), ...meta }];
    })
    .sort((a, b) => compareVersionsDesc(a.version, b.version));
}

/** 版本锚点：#desktop-0.60.0 / #mobile-0.2.7，同时决定打开哪一端 */
export const releaseAnchor = (platform: ReleasePlatform, version: string) =>
  `${platform}-${version}`;

export const overviewAnchor = (platform: ReleasePlatform) => `${platform}-overview`;

export function parseReleaseHash(hash: string): ReleaseHash {
  const decoded = decodeURIComponent(hash);
  const overviewMatch = /^#?(desktop|mobile)-overview$/.exec(decoded);
  if (overviewMatch) {
    return { platform: overviewMatch[1] as ReleasePlatform, overview: true };
  }
  const match = /^#?(desktop|mobile)(?:-(\d+\.\d+\.\d+))?$/.exec(decoded);
  if (!match) return { platform: "desktop" };
  return { platform: match[1] as ReleasePlatform, version: match[2] };
}

function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map(token => token.replace(/^v(?=\d)/, ""));
}

/** 左侧目录实时筛选：支持版本号（带或不带 v）与多关键词组合，及「只看含新功能」 */
export function filterReleaseNotes(
  notes: readonly ReleaseNote[],
  query: string,
  onlyFeatures: boolean
): ReleaseNote[] {
  const tokens = tokenizeQuery(query);
  return notes.filter(note => {
    if (onlyFeatures && !note.hasFeatures) return false;
    if (!tokens.length) return true;
    const versionLower = note.version.toLowerCase();
    const textLower = note.plainText.toLowerCase();
    return tokens.every(token => versionLower.includes(token) || textLower.includes(token));
  });
}

function buildExcerpt(text: string, index: number, length: number, maxLength = 120) {
  const flat = text.replace(/\s+/g, " ");
  const normalizedIdx = Math.max(0, Math.min(index, flat.length));
  const half = Math.floor((maxLength - length) / 2);
  let start = Math.max(0, normalizedIdx - half);
  const end = Math.min(flat.length, start + maxLength);
  if (end - start < maxLength) start = Math.max(0, end - maxLength);

  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  const excerpt = `${prefix}${flat.slice(start, end)}${suffix}`;
  const matchStart = prefix.length + (normalizedIdx - start);
  return {
    excerpt,
    matchRange: [matchStart, Math.min(excerpt.length, matchStart + length)] as const,
  };
}

/** 跨桌面端与手机端检索版本与正文，版本号精确/前缀命中排前 */
export function searchAllReleases(
  notesByPlatform: Record<ReleasePlatform, readonly ReleaseNote[]>,
  query: string,
  limit = 40
): ReleaseSearchHit[] {
  const tokens = tokenizeQuery(query);
  if (!tokens.length) return [];

  const ranked: { score: number; hit: ReleaseSearchHit }[] = [];
  for (const platform of ["desktop", "mobile"] as const) {
    for (const note of notesByPlatform[platform]) {
      const versionLower = note.version.toLowerCase();
      const flatPlain = note.plainText.replace(/\s+/g, " ");
      const plainLower = flatPlain.toLowerCase();

      if (!tokens.every(token => versionLower.includes(token) || plainLower.includes(token))) {
        continue;
      }

      const primary = tokens[0];
      const versionIdx = tokens.length === 1 ? versionLower.indexOf(primary) : -1;
      let firstTextIdx = -1;
      let firstTextLen = 0;
      for (const token of tokens) {
        const idx = plainLower.indexOf(token);
        if (idx >= 0 && (firstTextIdx < 0 || idx < firstTextIdx)) {
          firstTextIdx = idx;
          firstTextLen = token.length;
        }
      }

      const score =
        versionLower === primary && tokens.length === 1
          ? 4
          : versionIdx === 0
            ? 3
            : versionIdx > 0
              ? 2
              : note.highlights.some(item =>
                    tokens.every(token => item.toLowerCase().includes(token))
                  )
                ? 1.5
                : 1;

      const excerptData =
        firstTextIdx >= 0
          ? buildExcerpt(flatPlain, firstTextIdx, firstTextLen)
          : { excerpt: note.highlights.slice(0, 2).join(" · "), matchRange: undefined };

      ranked.push({
        score,
        hit: {
          platform,
          note,
          excerpt: excerptData.excerpt,
          matchRange: excerptData.matchRange,
          versionRange:
            versionIdx >= 0 ? ([versionIdx, versionIdx + primary.length] as const) : undefined,
        },
      });
    }
  }

  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit).map(entry => entry.hit);
}
