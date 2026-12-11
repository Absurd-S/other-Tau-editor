/**
 * 关键词检索 vs 开启嵌入模型后的混合检索对比示意：
 * 切换不同查询词，直观看到相同资料库在开启/关闭嵌入模型时能找回哪些旧笔记。
 */
import { useState } from "react";
import { BookOpen, FileText, Layers, PenLine, Search, Sparkles } from "lucide-react";
import { cn } from "@tau/ui";

interface CompareHit {
  id: string;
  kind: "卡片" | "文章" | "日记" | "摘录";
  title: string;
  excerpt: string;
  matchType: "exact" | "semantic";
  reason: string;
}

interface CompareScenario {
  query: string;
  hint: string;
  hits: CompareHit[];
}

const SCENARIOS: CompareScenario[] = [
  {
    query: "注意力残留",
    hint: "原文里没写这个词，只写了它的意思",
    hits: [
      {
        id: "a1",
        kind: "文章",
        title: "为什么总是越忙越没有产出",
        excerpt: "真正拖慢进度的，往往是频繁切换任务带来的「注意力残留」。",
        matchType: "exact",
        reason: "命中关键词",
      },
      {
        id: "c1",
        kind: "卡片",
        title: "切换任务后心还留在上一件事上",
        excerpt: "哪怕只回了一条消息，回到代码上也要十来分钟才能重新沉进去。",
        matchType: "semantic",
        reason: "语义相近 · 描述同一现象",
      },
      {
        id: "d1",
        kind: "日记",
        title: "2026-10-14 晚间复盘",
        excerpt: "下午边改文档边盯群消息，结果两件事都没做好，脑子一直被前一个问题牵着走。",
        matchType: "semantic",
        reason: "语义相近 · 个人体验实例",
      },
    ],
  },
  {
    query: "怎么克服拖延",
    hint: "用口语提问，找回不同说法的方法卡片",
    hits: [
      {
        id: "c2",
        kind: "卡片",
        title: "先把第一步拆小到五分钟能做完",
        excerpt: "不是懒，是任务太大让人无从下手。把「写完报告」改成「先列三个小标题」。",
        matchType: "semantic",
        reason: "语义相近 · 拆解启动阻力",
      },
      {
        id: "e2",
        kind: "摘录",
        title: "行动往往走在动力前面",
        excerpt: "出自《深度工作》· 批注：等有状态再开始，往往一整天都不会开始。",
        matchType: "semantic",
        reason: "语义相近 · 读书划线与批注",
      },
      {
        id: "d2",
        kind: "日记",
        title: "2026-11-02 番茄专注记录",
        excerpt: "今天拖延了一上午，开了 25 分钟番茄钟后反而一口气写完两页。",
        matchType: "exact",
        reason: "命中关键词",
      },
    ],
  },
  {
    query: "间隔重复为什么有效",
    hint: "把闪卡、原理卡片和读书笔记串在一起",
    hits: [
      {
        id: "c3",
        kind: "卡片",
        title: "快忘的时候再看一次，记得最牢",
        excerpt: "反复连读十遍不如隔几天主动回想一次，提取越费力，记忆加固越明显。",
        matchType: "semantic",
        reason: "语义相近 · 解释记忆原理",
      },
      {
        id: "a3",
        kind: "文章",
        title: "我的间隔重复复习习惯",
        excerpt: "把概念拆成小闪卡，每天花十分钟清完到期队列，比考前突击轻松得多。",
        matchType: "exact",
        reason: "命中关键词",
      },
      {
        id: "e3",
        kind: "摘录",
        title: "提取练习比重复阅读更能巩固长期记忆",
        excerpt: "出自《认知天性》第 2 章 · 批注：这就是为什么填空题比只看笔记管用。",
        matchType: "semantic",
        reason: "语义相近 · 理论出处",
      },
    ],
  },
];

function kindIcon(kind: CompareHit["kind"]) {
  switch (kind) {
    case "卡片":
      return Layers;
    case "文章":
      return FileText;
    case "日记":
      return PenLine;
    case "摘录":
      return BookOpen;
  }
}

export default function SemanticCompareDemo() {
  const [scenarioIdx, setScenarioIdx] = useState(0);
  const [hybrid, setHybrid] = useState(true);

  const scenario = SCENARIOS[scenarioIdx];
  const visibleHits = hybrid
    ? scenario.hits
    : scenario.hits.filter(hit => hit.matchType === "exact");
  const semanticExtraCount = scenario.hits.filter(hit => hit.matchType === "semantic").length;

  return (
    <div className="bg-page border-line-1 shadow-paper overflow-hidden rounded-[14px] border p-4 select-none">
      {/* 顶部控制栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {SCENARIOS.map((item, idx) => (
            <button
              key={item.query}
              type="button"
              onClick={() => setScenarioIdx(idx)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] transition-colors",
                scenarioIdx === idx
                  ? "border-accent bg-accent-soft text-accent-text font-medium"
                  : "border-line-1 bg-surface text-ink-2 hover:bg-hover"
              )}
            >
              <Search className="size-3" strokeWidth={1.8} />
              {item.query}
            </button>
          ))}
        </div>

        <div className="bg-surface border-line-1 inline-flex rounded-full border p-0.5 text-[11.5px]">
          <button
            type="button"
            onClick={() => setHybrid(false)}
            className={cn(
              "rounded-full px-2.5 py-1 transition-colors",
              !hybrid ? "bg-selected text-accent-text font-medium" : "text-ink-2 hover:text-ink-1"
            )}
          >
            仅关键词
          </button>
          <button
            type="button"
            onClick={() => setHybrid(true)}
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2.5 py-1 transition-colors",
              hybrid ? "bg-selected text-accent-text font-medium" : "text-ink-2 hover:text-ink-1"
            )}
          >
            <Sparkles className="size-3" strokeWidth={1.9} />
            启用嵌入模型（混合）
          </button>
        </div>
      </div>

      {/* 说明行 */}
      <div className="text-ink-3 mt-3 flex flex-wrap items-center justify-between gap-2 text-[12px]">
        <span>场景：{scenario.hint}</span>
        <span>
          找到 <strong className="text-ink-1">{visibleHits.length}</strong> 条
          {!hybrid && semanticExtraCount > 0 && (
            <span className="text-accent-text ml-1">
              （开启嵌入模型可多找回 {semanticExtraCount} 条换了说法的笔记）
            </span>
          )}
        </span>
      </div>

      {/* 结果卡片 */}
      <div className="mt-2.5 grid gap-2">
        {visibleHits.map(hit => {
          const Icon = kindIcon(hit.kind);
          return (
            <div
              key={hit.id}
              className={cn(
                "bg-surface rounded-[10px] border p-3 transition-colors",
                hit.matchType === "semantic" ? "border-accent/35" : "border-line-1"
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="bg-page text-ink-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]">
                  <Icon className="size-3" strokeWidth={1.8} />
                  {hit.kind}
                </span>
                <span className="text-ink-1 text-[13px] font-medium">{hit.title}</span>
                <span
                  className={cn(
                    "ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                    hit.matchType === "semantic"
                      ? "bg-accent-soft text-accent-text"
                      : "bg-ok-soft text-ok"
                  )}
                >
                  {hit.matchType === "semantic" && <Sparkles className="size-2.5" />}
                  {hit.reason}
                </span>
              </div>
              <p className="text-ink-2 mt-1.5 text-[12.5px] leading-relaxed">{hit.excerpt}</p>
            </div>
          );
        })}
      </div>
    </div>
  );
}
