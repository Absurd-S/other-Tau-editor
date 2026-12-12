import { formatListTime } from "../../utils/contentTime";
import { useMobileCardsI18n } from "./i18n";
// 卡片列表项：整卡点开详情，长按呼出快捷菜单（列表保持零常驻按钮）。
// 头部 = 置顶徽标（仅置顶卡显示）+ 排序指标（按字数/关联排序时显示）+ 右侧时间；标签用品牌色 # chip。

import { memo, useCallback, useMemo, useState } from "react";
import { Pin } from "lucide-react";
import { useMobileContentKit } from "../../services/editorKit";
import type { Descendant } from "slate";
import { Editor, createValueDocument } from "@tau/editor";
import { isEditorContentEmpty } from "./editorContentUtils";
import type { CardListItem, CardListSort } from "../../types";
import TagChips from "./TagChips";
import { BatchSelectIndicator } from "../../components/batch/BatchSelectIndicator";
import { useReadonlyContentSync } from "../../hooks/useReadonlyContentSync";
import { useLibraryItemPress } from "../../components/batch/useLibraryItemPress";

interface CardItemProps {
  item: CardListItem;
  sort?: CardListSort;
  onPreviewCard: (cardId: number) => void;
  onLongPressCard?: (item: CardListItem) => void;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (cardId: number) => void;
}

const CardItem = memo(
  ({
    item,
    sort = "created",
    onPreviewCard,
    onLongPressCard,
    selectionMode = false,
    selected = false,
    onToggleSelect,
  }: CardItemProps) => {
    const { t, locale } = useMobileCardsI18n();
    const contentKit = useMobileContentKit("read");
    const editorContent = useMemo(() => {
      if (Array.isArray(item.content) && item.content.length > 0) {
        return item.content.slice(0, 3);
      }
      return [];
    }, [item.content]);
    const [document, setDocument] = useState(() => createValueDocument(editorContent));
    const handleSyncedContent = useCallback((nextContent: Descendant[]) => {
      setDocument(createValueDocument(nextContent.slice(0, 3)));
    }, []);

    useReadonlyContentSync(item.contentId, {
      initialContent: editorContent,
      onContentSync: handleSyncedContent,
    });

    const bindPress = useLibraryItemPress<CardListItem>(
      card => (selectionMode ? onToggleSelect?.(card.id) : onPreviewCard(card.id)),
      selectionMode ? undefined : onLongPressCard
    );

    const displayTime = sort === "created" ? item.createTime : item.updateTime;
    const sortMetric =
      sort === "words"
        ? t("metric.words", {
            count: item.count,
            amount: item.count.toLocaleString(locale),
          })
        : sort === "links"
          ? t("metric.links", {
              count: item.linkCount,
              amount: item.linkCount.toLocaleString(locale),
            })
          : null;

    return (
      <article
        className={`card pop-in rounded-card relative w-full overflow-hidden px-4 pt-3 pb-3.5 transition-[transform,box-shadow,background-color] duration-200 active:scale-[0.97] ${
          selectionMode && selected ? "ring-accent/55 bg-selected/45 ring-[1.5px] ring-inset" : ""
        }`}
      >
        <button
          type="button"
          aria-pressed={selectionMode ? selected : undefined}
          onContextMenu={
            onLongPressCard && !selectionMode ? event => event.preventDefault() : undefined
          }
          {...bindPress(item)}
          className="w-full text-left"
        >
          <div className="mb-2.5 flex items-center gap-2">
            {selectionMode ? <BatchSelectIndicator checked={selected} /> : null}
            {item.isTop ? (
              <span className="bg-accent-soft text-accent-text inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold">
                <Pin size={11} strokeWidth={2.3} aria-hidden="true" />
                {t("pin.badge")}
              </span>
            ) : null}
            <span className="text-ink-2 text-tau-sm ml-auto flex items-center gap-2 tabular-nums">
              {sortMetric ? <span className="text-ink-3 text-[11.5px]">{sortMetric}</span> : null}
              <span>{formatListTime(displayTime, locale, time => t("yesterday", { time }))}</span>
            </span>
          </div>

          <div className="pointer-events-none min-w-0">
            {!isEditorContentEmpty(document.initialValue) ? (
              <Editor
                kit={contentKit}
                // 与详情页同为阅读正文档，列表点开不跳变
                className="mobile-card-editor-content overflow-hidden"
                readonly={true}
                document={document}
              />
            ) : (
              <p className="text-ink-1 text-tau-body-lg line-clamp-1 font-bold">
                {item.excerpt?.split("\n")[0] || t("fallback", { id: item.id })}
              </p>
            )}
          </div>

          <TagChips tags={item.tags} className="mt-2.5" />
        </button>
      </article>
    );
  }
);

export default CardItem;
