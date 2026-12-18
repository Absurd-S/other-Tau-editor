/**
 * 侧栏「日记」入口的子项（协作页同款侧栏嵌套）：标签即频道。
 * 日记页在栈顶时于入口下方展开：各标签（按使用次数排）+ 无标签；点击经页面参数 id
 * 切到该频道（`tag:<名>` / `untagged`），再点当前项回到全部。
 * 悬停行末计数位原位切换 ⋯（或右键该行）弹出与 TagPicker 同源的标签编辑浮层（改名 / 改色 / 清理）。
 * 页内因此不再放标签栏——全局只剩一条侧栏（PREFERENCES「页内不再放第二条侧栏」）。
 */

import { useDiaryI18n } from "../i18n";
import { useMemo, useState } from "react";
import { Hash, MoreHorizontal } from "lucide-react";
import { Popover, cn, toast, type TagColor } from "@tau/ui";
import {
  normalizeTagName,
  parseScope,
  rankTags,
  scopeId,
  tagCounts,
  type DiaryScope,
  type DiaryTag,
} from "../model";
import { useDiaryMutations, useDiarySnapshot } from "../queries";
import { TagDot } from "./bits";
import { ClearTagDialog, TagManagePanel } from "./TagPicker";

export function DiaryNavTags({
  selectedId,
  onSelect,
}: {
  selectedId?: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useDiaryI18n();
  const { snapshot } = useDiarySnapshot();
  const mutations = useDiaryMutations();
  const [editing, setEditing] = useState<string | null>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const counts = useMemo(() => tagCounts(snapshot?.moments ?? []), [snapshot]);
  const tags = useMemo(() => rankTags(snapshot?.tags ?? [], counts), [snapshot, counts]);
  if (!snapshot) return null;
  const current = parseScope(selectedId);
  const untagged = snapshot.moments.filter(m => !m.tags.length).length;
  const select = (scope: DiaryScope) =>
    onSelect(scopeId(scope) === scopeId(current) ? "" : scopeId(scope));

  const renameTag = async (from: string, to: string) => {
    const target = normalizeTagName(to);
    if (!target || target === from) return;
    const viewingRenamed = current.kind === "tag" && current.tag === from;
    const pending = mutations.renameTag(from, target);
    if (viewingRenamed) {
      onSelect(scopeId({ kind: "tag", tag: target }));
    }
    try {
      const res = await pending;
      toast.success(
        res.merged ? t("tag.merged", { from, to: target }) : t("tag.renamed", { from, to: target })
      );
    } catch {
      if (viewingRenamed) {
        onSelect(scopeId({ kind: "tag", tag: from }));
      }
      toast.error(t("tag.renameFailed"));
      throw new Error("重命名标签失败");
    } finally {
      setEditing(null);
    }
  };

  return (
    <div className="mt-0.5 mb-1 space-y-px" role="group" aria-label={t("tag.diary")}>
      {tags.map(tag => (
        <NavTagRow
          key={tag.name}
          tag={tag}
          tags={tags}
          counts={counts}
          active={current.kind === "tag" && current.tag === tag.name}
          editing={editing === tag.name}
          onEditingChange={open =>
            setEditing(prev => (open ? tag.name : prev === tag.name ? null : prev))
          }
          onSelect={() => select({ kind: "tag", tag: tag.name })}
          onRename={renameTag}
          onRecolor={color => void mutations.recolor(tag.name, color)}
          onClear={() => {
            setEditing(null);
            setClearing(tag.name);
          }}
        />
      ))}
      {untagged > 0 && (
        <NavChild
          active={current.kind === "untagged"}
          label={t("untagged")}
          count={untagged}
          glyph={<Hash className="text-ink-3 size-[13px]" strokeWidth={1.75} />}
          onClick={() => select({ kind: "untagged" })}
        />
      )}
      <ClearTagDialog
        name={clearing}
        count={clearing ? (counts.get(clearing) ?? 0) : 0}
        onOpenChange={open => !open && setClearing(null)}
        onConfirm={async name => {
          await mutations.clearTag(name);
          if (current.kind === "tag" && current.tag === name) onSelect("");
          toast.success(t("tag.cleared", { name }));
        }}
      />
    </div>
  );
}

function NavTagRow({
  tag,
  tags,
  counts,
  active,
  editing,
  onEditingChange,
  onSelect,
  onRename,
  onRecolor,
  onClear,
}: {
  tag: DiaryTag;
  tags: DiaryTag[];
  counts: Map<string, number>;
  active: boolean;
  editing: boolean;
  onEditingChange: (open: boolean) => void;
  onSelect: () => void;
  onRename: (from: string, to: string) => Promise<void>;
  onRecolor: (color: TagColor) => void;
  onClear: () => void;
}) {
  const { t, locale } = useDiaryI18n();
  const count = counts.get(tag.name) ?? 0;

  return (
    // 让出父项图标列（按 body 字号折算）放在行外：高亮只盖色点起的一段，色点落在父项文字列
    <div className="flex gap-2.5">
      <span aria-hidden className="text-tau-body w-[1.06em] shrink-0" />
      <div
        onContextMenu={e => {
          e.preventDefault();
          onEditingChange(true);
        }}
        className={cn(
          "group/tag text-tau-meta ease-tau-out flex h-[calc(1.5em+10px)] min-w-0 flex-1 items-center rounded-[9px] pr-1.5 transition-[background,color] duration-[160ms]",
          // 子项选中 = 当前频道：accent 淡底（父项此时降为「所在区」样式，同协作页）
          active
            ? "bg-selected text-ink-1 font-medium"
            : editing
              ? "bg-hover text-ink-1"
              : "text-ink-2 hover:bg-hover hover:text-ink-1"
        )}
      >
        <button
          type="button"
          onClick={onSelect}
          aria-current={active ? "page" : undefined}
          title={active ? t("tag.all") : t("tag.only", { name: tag.name })}
          className="flex h-full min-w-0 flex-1 items-center gap-2.5 pr-1 pl-2.5 text-left"
        >
          <span className="grid w-[13px] shrink-0 place-items-center">
            <TagDot color={tag.color} className="size-[7px]" />
          </span>
          <span className="min-w-0 flex-1 truncate">{tag.name}</span>
        </button>
        {/* 计数与 ⋯ 叠在同一固定槽位：悬停或浮层打开时原位切换，不改变行宽 */}
        <span className="relative grid h-[21px] min-w-[21px] shrink-0 place-items-center">
          <span
            className={cn(
              "text-tau-tiny text-ink-3 font-normal tabular-nums group-hover/tag:invisible",
              editing && "invisible"
            )}
          >
            {count.toLocaleString(locale)}
          </span>
          <Popover
            open={editing}
            onOpenChange={onEditingChange}
            placement="right-start"
            arrow={false}
            className="w-[268px]"
            trigger={
              <button
                type="button"
                title={t("tag.manage")}
                aria-label={`${t("tag.manage")} ${tag.name}`}
                className={cn(
                  "text-ink-3 hover:text-ink-1 aria-expanded:text-ink-1 absolute inset-0 grid cursor-pointer place-items-center rounded-[6px] opacity-0 outline-none focus-visible:opacity-100 group-hover/tag:opacity-100",
                  editing && "opacity-100"
                )}
              >
                <MoreHorizontal className="size-[13px]" strokeWidth={1.75} />
              </button>
            }
          >
            {editing && (
              <TagManagePanel
                tag={tag}
                count={count}
                tags={tags}
                counts={counts}
                onRename={onRename}
                onRecolor={onRecolor}
                onClear={onClear}
              />
            )}
          </Popover>
        </span>
      </div>
    </div>
  );
}

function NavChild({
  active,
  label,
  count,
  glyph,
  onClick,
}: {
  active: boolean;
  label: string;
  count: number;
  glyph: React.ReactNode;
  onClick: () => void;
}) {
  const { t, locale } = useDiaryI18n();
  return (
    <div className="flex gap-2.5">
      <span aria-hidden className="text-tau-body w-[1.06em] shrink-0" />
      <button
        type="button"
        onClick={onClick}
        aria-current={active ? "page" : undefined}
        title={active ? t("tag.all") : t("tag.only", { name: label })}
        className={cn(
          "text-tau-meta ease-tau-out flex h-[calc(1.5em+10px)] min-w-0 flex-1 items-center gap-2.5 rounded-[9px] px-2.5 text-left transition-[background,color] duration-[160ms]",
          active
            ? "bg-selected text-ink-1 font-medium"
            : "text-ink-2 hover:bg-hover hover:text-ink-1"
        )}
      >
        <span className="grid w-[13px] shrink-0 place-items-center">{glyph}</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="text-tau-tiny text-ink-3 font-normal tabular-nums">
          {count.toLocaleString(locale)}
        </span>
      </button>
    </div>
  );
}
