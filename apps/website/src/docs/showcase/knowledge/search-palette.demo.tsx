/**
 * 全局搜索面板（⌘K）示意：支持输入关键词、点击范围标签、使用「卡片:」「电子书:」前缀筛选，
 * 体验关键词与语义混合命中，以及末尾「输入即记录」快速添加待办与日程。
 */
import { useState } from "react";
import {
  BookOpen,
  CalendarPlus,
  Check,
  Command,
  FileText,
  Highlighter,
  Layers,
  ListPlus,
  Repeat,
  Search,
  Sparkles,
  SunMoon,
  X,
} from "lucide-react";
import { cn } from "@tau/ui";
import { AppWindow } from "../AppWindow.tsx";

type ScopeKey = "all" | "card" | "article" | "ebook" | "excerpt" | "flashcard" | "cmd";

interface SearchItem {
  id: string;
  scope: Exclude<ScopeKey, "all">;
  typeLabel: string;
  tagCls: string;
  title: string;
  snippet: string;
  meta: string;
  keywords: string[];
  semanticQueries?: string[];
}

const SCOPES: { key: ScopeKey; label: string; prefix?: string }[] = [
  { key: "all", label: "全部" },
  { key: "card", label: "卡片", prefix: "卡片" },
  { key: "article", label: "文章", prefix: "文章" },
  { key: "ebook", label: "电子书", prefix: "电子书" },
  { key: "excerpt", label: "摘录", prefix: "摘录" },
  { key: "flashcard", label: "闪卡", prefix: "闪卡" },
  { key: "cmd", label: "命令与页面", prefix: "命令" },
];

const ITEMS: SearchItem[] = [
  {
    id: "card-residue",
    scope: "card",
    typeLabel: "卡片",
    tagCls: "bg-ok-soft text-ok",
    title: "切换任务后心还留在上一件事上",
    snippet: "哪怕只回了一条微信，回到代码上也要十来分钟才能重新沉进去。",
    meta: "3 天前",
    keywords: ["切换任务", "微信", "专注", "深度工作", "卡片"],
    semanticQueries: ["注意力残留", "专注", "分心", "深度工作"],
  },
  {
    id: "card-block",
    scope: "card",
    typeLabel: "卡片",
    tagCls: "bg-ok-soft text-ok",
    title: "每天留出两小时不看消息",
    snippet: "把上午 9:00–11:00 设为免打扰时间块，只处理一件高价值任务。",
    meta: "上周",
    keywords: ["消息", "时间块", "专注", "深度工作"],
    semanticQueries: ["注意力残留", "深度工作", "专注"],
  },
  {
    id: "article-weekly",
    scope: "article",
    typeLabel: "文章",
    tagCls: "bg-info-soft text-info",
    title: "为什么总是越忙越没有产出",
    snippet: "整理《深度工作》的读书笔记时发现，真正拖慢进度的往往是注意力残留。",
    meta: "5 天前",
    keywords: ["注意力残留", "深度工作", "产出", "复盘", "周报"],
    semanticQueries: ["注意力残留", "专注", "深度工作"],
  },
  {
    id: "ebook-deepwork",
    scope: "ebook",
    typeLabel: "电子书",
    tagCls: "bg-tag-4-soft text-tag-4",
    title: "深度工作 · Cal Newport",
    snippet: "EPUB · 读至第 3 章「远离社交媒体」· 42%",
    meta: "昨天",
    keywords: ["深度工作", "cal newport", "epub", "专注"],
    semanticQueries: ["注意力残留", "专注", "深度工作"],
  },
  {
    id: "excerpt-deepwork",
    scope: "excerpt",
    typeLabel: "摘录",
    tagCls: "bg-tag-2-soft text-tag-2",
    title: "深度工作是一种越来越稀缺、也越来越有价值的能力",
    snippet: "出自《深度工作》第 1 章 · 批注：减少浅层事务才有时间思考",
    meta: "2 天前",
    keywords: ["深度工作", "稀缺", "专注", "浅层事务"],
    semanticQueries: ["注意力残留", "专注", "深度工作"],
  },
  {
    id: "flashcard-residue",
    scope: "flashcard",
    typeLabel: "闪卡",
    tagCls: "bg-warn-soft text-warn",
    title: "什么是注意力残留？",
    snippet: "答：从一件事切换到另一件事时，部分注意力仍停留在上一件事上。",
    meta: "卡组：认知心理学",
    keywords: ["注意力残留", "切换", "闪卡"],
    semanticQueries: ["注意力残留", "分心"],
  },
  {
    id: "cmd-theme",
    scope: "cmd",
    typeLabel: "命令",
    tagCls: "bg-hover text-ink-2",
    title: "切换深色 / 浅色外观",
    snippet: "立即在暖纸浅色与夜间深色主题之间切换",
    meta: "快捷动作",
    keywords: ["主题", "深色", "浅色", "外观", "切换"],
  },
  {
    id: "cmd-embedding",
    scope: "cmd",
    typeLabel: "页面",
    tagCls: "bg-hover text-ink-2",
    title: "打开设置 › 嵌入模型",
    snippet: "查看语义索引进度、切换本地或云端嵌入模型",
    meta: "设置",
    keywords: ["嵌入", "设置", "索引", "语义", "模型"],
  },
];

const QUICK_PROMPTS = [
  { label: "注意力残留", value: "注意力残留" },
  { label: "卡片: 深度工作", value: "卡片: 深度工作" },
  { label: "电子书: 深度", value: "电子书: 深度" },
  { label: "明天下午三点整理周报", value: "明天下午三点整理周报" },
];

const PREFIX_MAP: Record<string, Exclude<ScopeKey, "all">> = {
  卡片: "card",
  文章: "article",
  电子书: "ebook",
  摘录: "excerpt",
  闪卡: "flashcard",
  命令: "cmd",
};

function parseInput(raw: string): {
  prefixScope: Exclude<ScopeKey, "all"> | null;
  keyword: string;
} {
  const match = raw.trim().match(/^([^\s:：]+)[:：]\s*(.*)$/);
  if (match && PREFIX_MAP[match[1]]) {
    return { prefixScope: PREFIX_MAP[match[1]], keyword: match[2].trim() };
  }
  return { prefixScope: null, keyword: raw.trim() };
}

function scopeIcon(scope: Exclude<ScopeKey, "all">) {
  switch (scope) {
    case "card":
      return Layers;
    case "article":
      return FileText;
    case "ebook":
      return BookOpen;
    case "excerpt":
      return Highlighter;
    case "flashcard":
      return Repeat;
    case "cmd":
      return Command;
  }
}

export default function SearchPaletteDemo() {
  const [rawInput, setRawInput] = useState("注意力残留");
  const [manualScope, setManualScope] = useState<ScopeKey>("all");
  const [semanticOn, setSemanticOn] = useState(true);
  const [toastText, setToastText] = useState<string | null>(null);

  const { prefixScope, keyword } = parseInput(rawInput);
  const activeScope: ScopeKey = prefixScope ?? manualScope;
  const lower = keyword.toLowerCase();

  const matched = ITEMS.map(item => {
    if (activeScope !== "all" && item.scope !== activeScope) return null;
    if (!lower) return { item, viaSemantic: false };

    const exact =
      item.title.toLowerCase().includes(lower) ||
      item.snippet.toLowerCase().includes(lower) ||
      item.keywords.some(k => k.toLowerCase().includes(lower) || lower.includes(k.toLowerCase()));
    if (exact) return { item, viaSemantic: false };

    const semantic =
      semanticOn &&
      Boolean(
        item.semanticQueries?.some(
          q => q.toLowerCase().includes(lower) || lower.includes(q.toLowerCase())
        )
      );
    if (semantic) return { item, viaSemantic: true };
    return null;
  })
    .filter((entry): entry is { item: SearchItem; viaSemantic: boolean } => entry !== null)
    .sort((a, b) => Number(a.viaSemantic) - Number(b.viaSemantic));

  const hasTimeHint = /明天|今天|后天|周[一二三四五六日]|点|上午|下午/.test(keyword);

  const flashToast = (message: string) => {
    setToastText(message);
  };

  return (
    <AppWindow active="cards" crumb="卡片库" height={490} paper={false}>
      <div className="relative flex h-full flex-col">
        {/* 背后淡化的工作区提示条 */}
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-ink-3 text-[11.5px]">点一条试试：</span>
            {QUICK_PROMPTS.map(sample => (
              <button
                key={sample.value}
                type="button"
                onClick={() => {
                  setRawInput(sample.value);
                  setManualScope("all");
                  setToastText(null);
                }}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors",
                  rawInput === sample.value
                    ? "border-accent bg-accent-soft text-accent-text font-medium"
                    : "border-line-1 bg-surface text-ink-2 hover:bg-hover"
                )}
              >
                {sample.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setSemanticOn(v => !v)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition-colors",
              semanticOn
                ? "border-accent/40 bg-accent-soft text-accent-text"
                : "border-line-1 bg-surface text-ink-3 hover:text-ink-1"
            )}
          >
            <Sparkles className="size-3" strokeWidth={1.9} />
            {semanticOn ? "嵌入模型：已启用" : "嵌入模型：未启用（仅关键词）"}
          </button>
        </div>

        {/* ⌘K 居中搜索面板 */}
        <div className="bg-surface border-line-1 shadow-float mx-auto flex min-h-0 w-full max-w-[600px] flex-1 flex-col overflow-hidden rounded-[14px] border">
          {/* 输入行 */}
          <div className="border-line-2 flex items-center gap-2 border-b px-3.5 py-2.5">
            <Search className="text-ink-3 size-4 shrink-0" strokeWidth={1.8} />
            {prefixScope && (
              <span className="bg-accent-soft text-accent-text inline-flex shrink-0 items-center gap-1 rounded-[6px] px-2 py-0.5 text-[11.5px] font-medium">
                {SCOPES.find(s => s.key === prefixScope)?.label}
              </span>
            )}
            <input
              value={rawInput}
              onChange={e => {
                setRawInput(e.target.value);
                setToastText(null);
              }}
              placeholder="搜索内容、命令，或输入「卡片: 关键词」按范围筛选…"
              className="text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 bg-transparent text-[13.5px] outline-none"
            />
            {rawInput && (
              <button
                type="button"
                aria-label="清空"
                onClick={() => {
                  setRawInput("");
                  setManualScope("all");
                  setToastText(null);
                }}
                className="text-ink-3 hover:bg-hover hover:text-ink-1 rounded-full p-1"
              >
                <X className="size-3.5" />
              </button>
            )}
            <kbd className="border-line-1 text-ink-3 rounded-[5px] border px-1.5 py-0.5 text-[10.5px]">
              Esc
            </kbd>
          </div>

          {/* 范围筛选 chips */}
          <div className="border-line-2 flex items-center gap-1 overflow-x-auto border-b px-3 py-1.5">
            {SCOPES.map(scope => {
              const active = activeScope === scope.key;
              return (
                <button
                  key={scope.key}
                  type="button"
                  onClick={() => {
                    if (prefixScope) setRawInput(keyword);
                    setManualScope(scope.key);
                  }}
                  className={cn(
                    "shrink-0 rounded-full px-2.5 py-0.5 text-[11.5px] transition-colors",
                    active
                      ? "bg-selected text-accent-text font-medium"
                      : "text-ink-2 hover:bg-hover hover:text-ink-1"
                  )}
                >
                  {scope.label}
                </button>
              );
            })}
          </div>

          {/* 结果列表 */}
          <div className="flex-1 overflow-y-auto px-2 py-2">
            {matched.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {matched.map(({ item, viaSemantic }) => {
                  const Icon = item.id === "cmd-theme" ? SunMoon : scopeIcon(item.scope);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => flashToast(`已打开${item.typeLabel}：「${item.title}」`)}
                      className="hover:bg-hover flex w-full items-start gap-2.5 rounded-[9px] px-2.5 py-2 text-left transition-colors"
                    >
                      <span className="bg-page text-ink-2 mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-[7px]">
                        <Icon className="size-3.5" strokeWidth={1.8} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-ink-1 truncate text-[13px] font-medium">
                            {item.title}
                          </span>
                          <span
                            className={cn(
                              "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                              item.tagCls
                            )}
                          >
                            {item.typeLabel}
                          </span>
                          {viaSemantic && (
                            <span className="bg-accent-soft text-accent-text inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium">
                              <Sparkles className="size-2.5" strokeWidth={2} />
                              语义相近
                            </span>
                          )}
                        </div>
                        <p className="text-ink-3 mt-0.5 truncate text-[11.5px]">{item.snippet}</p>
                      </div>
                      <span className="text-ink-3 shrink-0 text-[11px]">{item.meta}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="text-ink-3 py-6 text-center text-[12.5px]">
                没有找到直接匹配的笔记，但可以直接作为待办或日程记下
              </div>
            )}

            {/* 输入即记录分组 */}
            {keyword && (
              <div className="border-line-2 mt-2 border-t pt-2">
                <div className="text-ink-3 px-2.5 pb-1 text-[11px] font-medium">输入即记录</div>
                <button
                  type="button"
                  onClick={() => flashToast(`已添加待办：「${keyword}」`)}
                  className="hover:bg-hover flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-1.5 text-left"
                >
                  <ListPlus className="text-accent size-4 shrink-0" strokeWidth={1.8} />
                  <span className="text-ink-1 truncate text-[12.5px]">
                    添加待办：<span className="font-medium">{keyword}</span>
                  </span>
                  <span className="text-ink-3 ml-auto text-[11px]">收件箱</span>
                </button>
                {hasTimeHint && (
                  <button
                    type="button"
                    onClick={() => flashToast(`已添加日程：「${keyword}」`)}
                    className="hover:bg-hover flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-1.5 text-left"
                  >
                    <CalendarPlus className="text-info size-4 shrink-0" strokeWidth={1.8} />
                    <span className="text-ink-1 truncate text-[12.5px]">
                      添加日程：<span className="font-medium">{keyword}</span>
                    </span>
                    <span className="text-ink-3 ml-auto text-[11px]">自动识别时间</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 底部提示栏 */}
          <div className="border-line-2 bg-page/60 text-ink-3 flex items-center justify-between border-t px-3.5 py-1.5 text-[11px]">
            <span>↑↓ 选择 · ↵ 打开 · ⇧←→ 切换范围</span>
            {toastText ? (
              <span className="text-ok inline-flex items-center gap-1 font-medium">
                <Check className="size-3" strokeWidth={2.2} />
                {toastText}
              </span>
            ) : (
              <span>已找到 {matched.length} 条结果</span>
            )}
          </div>
        </div>
      </div>
    </AppWindow>
  );
}
