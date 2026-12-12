// 脉络浮层（SnapSheet）：分区顺序对齐桌面 ContextPopoverContent——来源、连接、被引用、
// 也出现在（投影 + Notebook 笔记）、衍生、被使用、被关联（插件内容）、相关问题；
// 移动端无「相关」与白板分区。
// 条目点击先关浮层再跳转（返回时浮层不残留）；无承载页面的类型只读展示。

import { contextKindLabel, useContextI18n } from "./i18n";
import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, ExternalLink, Waypoints } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { SnapSheet, type SnapSheetState } from "../../components/SnapSheet";
import { useNavigator } from "../../router";
import { ENTITY_KIND_META, LINEAGE_KIND_META, USAGE_KIND_META, contextCount } from "./model";
import {
  canOpenContextEntity,
  canOpenContextNode,
  openContextEntity,
  openContextNode,
} from "./open";
import { EntityKindIcon } from "./EntityKindIcon";
import type {
  ContextBacklink,
  ContextEntity,
  ContextLineageItem,
  ContextLink,
  ContextUsage,
  EntityContext,
} from "./types";

type ContextSheetProps = {
  open: boolean;
  context: EntityContext;
  onClose: () => void;
};

function kindMetaOf(kind: string) {
  return LINEAGE_KIND_META[kind] ?? { icon: Waypoints };
}

function SectionHeader({ label, count }: { label: string; count: number }) {
  return (
    <div className="border-line-1 flex items-center border-b py-3">
      <span className="text-ink-3 text-[11px] font-bold tracking-[0.14em]">
        {label} · {count}
      </span>
    </div>
  );
}

/** 实体的一行：有承载页面的可点击跳转，其余只读展示。 */
/** 条目跳转：先关浮层再推入目标页，浮层（含全局 touchmove 拦截）不随下层页残留 */
type OpenHandlers = {
  onOpenEntity: (entity: ContextEntity) => void;
  onOpenNode: (item: ContextLineageItem | ContextUsage) => void;
};

function EntityLine({
  entity,
  className = "",
  suffix,
  onOpen,
}: {
  entity: ContextEntity;
  className?: string;
  suffix?: ReactNode;
  onOpen: OpenHandlers["onOpenEntity"];
}) {
  const context = useContextI18n();
  const meta = ENTITY_KIND_META[entity.kind] ?? {
    icon: Waypoints,
  };
  const Icon = meta.icon;
  const openable = canOpenContextEntity(entity);
  const content = (
    <>
      <EntityKindIcon
        svg={entity.pluginEntity?.icon}
        fallback={Icon}
        className="text-ink-3 shrink-0"
      />
      <span className="text-ink-2 w-[52px] shrink-0 truncate text-[11.5px]">
        {entity.pluginEntity?.label || entity.kindLabel || contextKindLabel(entity.kind, context)}
      </span>
      <span className="text-ink-1 min-w-0 flex-1 truncate text-[13.5px] font-medium">
        {entity.title}
      </span>
      {suffix}
      {openable ? <ChevronRight size={14} className="text-ink-3 shrink-0" /> : null}
    </>
  );
  const layout = `flex w-full items-center gap-3 text-left ${className}`;
  return openable ? (
    <button type="button" className={layout} onClick={() => onOpen(entity)}>
      {content}
    </button>
  ) : (
    <div className={layout}>{content}</div>
  );
}

function ContextEntityRow({
  entity,
  onOpen,
}: {
  entity: ContextEntity;
  onOpen: OpenHandlers["onOpenEntity"];
}) {
  return <EntityLine entity={entity} className="py-3" onOpen={onOpen} />;
}

function ContextLinkRow({
  link,
  onOpen,
}: {
  link: ContextLink;
  onOpen: OpenHandlers["onOpenEntity"];
}) {
  const { t } = useContextI18n();
  return (
    <EntityLine
      entity={link.entity}
      className="py-3"
      onOpen={onOpen}
      suffix={
        link.inlineOnly ? (
          <span className="text-ink-3 shrink-0 text-[11px]">{t("inline")}</span>
        ) : null
      }
    />
  );
}

function ContextBacklinkRow({
  backlink,
  onOpen,
}: {
  backlink: ContextBacklink;
  onOpen: OpenHandlers["onOpenEntity"];
}) {
  return (
    <div className="py-3">
      <EntityLine entity={backlink.source} onOpen={onOpen} />
      {backlink.snippets.map((snippet, index) => (
        <p key={index} className="text-ink-3 mt-1.5 line-clamp-2 text-[12px] leading-[1.6]">
          {snippet.before}
          <span className="text-ink-1 font-semibold">{snippet.label}</span>
          {snippet.after}
        </p>
      ))}
    </div>
  );
}

function isSafeHttpUrl(url: string | undefined): url is string {
  return Boolean(url && /^https?:\/\//i.test(url));
}

function ContextNodeRow({
  item,
  onOpen,
}: {
  item: ContextLineageItem | ContextUsage;
  onOpen: OpenHandlers["onOpenNode"];
}) {
  const context = useContextI18n();
  const { t } = context;
  const [expanded, setExpanded] = useState(false);
  const lineage = "nodeId" in item ? item : null;
  const usage = lineage ? null : (item as ContextUsage);
  const meta = usage ? USAGE_KIND_META[usage.kind] : kindMetaOf(item.kind);
  const Icon = meta.icon;
  const missing = lineage ? lineage.missing : false;
  const title = item.title || (missing ? t("deleted") : t("untitled"));
  const openable = canOpenContextNode(item);
  const safeUrl = lineage && isSafeHttpUrl(lineage.url) ? lineage.url : null;
  const previewText = lineage?.excerpt?.trim() || null;
  const hasInlinePreview = !openable && !missing && Boolean(previewText || safeUrl);

  const rowBody = (
    <>
      <Icon size={15} className="text-ink-3 shrink-0" aria-hidden />
      <span className="text-ink-2 w-[52px] shrink-0 truncate text-[11.5px]">
        {contextKindLabel(item.kind, context)}
      </span>
      <span
        className={`min-w-0 flex-1 truncate text-[13.5px] font-medium ${
          missing ? "text-ink-3" : "text-ink-1"
        }`}
      >
        {usage?.completed ? <span className="text-ink-3 mr-1.5 line-through">{title}</span> : title}
      </span>
    </>
  );

  if (openable) {
    return (
      <button
        type="button"
        className="flex w-full items-center gap-3 py-3 text-left"
        onClick={() => onOpen(item)}
      >
        {rowBody}
        <ChevronRight size={14} className="text-ink-3 shrink-0" aria-hidden />
      </button>
    );
  }

  if (hasInlinePreview) {
    return (
      <div className="py-1">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`${title} · ${t("preview.toggle")}`}
          className="flex w-full items-center gap-3 py-2 text-left"
          onClick={() => setExpanded(prev => !prev)}
        >
          {rowBody}
          <span className="text-ink-3 inline-flex shrink-0 items-center gap-0.5 text-[11px] font-semibold">
            <span>{t(expanded ? "preview.collapse" : "preview.expand")}</span>
            <ChevronDown
              size={13}
              className={`transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
              aria-hidden
            />
          </span>
        </button>
        {expanded ? (
          <div className="bg-page mb-2 rounded-xl px-3 py-2.5">
            {lineage?.meta ? (
              <p className="text-ink-3 mb-1.5 text-[11.5px]">{lineage.meta}</p>
            ) : null}
            {previewText ? (
              <p className="text-ink-2 text-[12.5px] leading-[1.6] whitespace-pre-wrap">
                {previewText}
              </p>
            ) : null}
            {safeUrl ? (
              <button
                type="button"
                onClick={() => void openUrl(safeUrl).catch(() => undefined)}
                className="text-accent-text mt-2 inline-flex items-center gap-1 text-[12px] font-semibold active:opacity-70"
              >
                <ExternalLink size={12.5} aria-hidden />
                <span>{t("preview.openLink")}</span>
              </button>
            ) : (
              <p className="text-ink-3 mt-2 text-[11px]">{t("preview.desktopLocate")}</p>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  const readonlyTag = missing
    ? t("deleted")
    : item.kind === "excerpt" ||
        item.kind === "pdf-annotation" ||
        item.kind === "web-clip" ||
        item.kind === "chat-session"
      ? t("readonly.source")
      : t("readonly.desktop");

  return (
    <div className="flex w-full items-center gap-3 py-3 text-left">
      {rowBody}
      <span className="text-ink-3 shrink-0 text-[11px]">{readonlyTag}</span>
    </div>
  );
}

export function ContextSheet({ open, context, onClose }: ContextSheetProps) {
  const { t } = useContextI18n();
  const [state, setState] = useState<SnapSheetState>("normal");
  const navigator = useNavigator();
  const openEntity = (entity: ContextEntity) => {
    if (!canOpenContextEntity(entity)) return;
    onClose();
    openContextEntity(navigator, entity);
  };
  const openNode = (item: ContextLineageItem | ContextUsage) => {
    if (!canOpenContextNode(item)) return;
    onClose();
    openContextNode(navigator, item);
  };
  const count = contextCount(context);
  const projections = [...context.projections, ...context.notebookProjections];

  return (
    <SnapSheet
      open={open}
      state={state}
      states={["normal", "full"]}
      normalHeight={0.72}
      onClose={onClose}
      onStateChange={next => setState(next)}
    >
      <>
        <SnapSheet.Handle />
        <header className="px-4 pb-2">
          <div className="flex items-center gap-2">
            <Waypoints size={15} className="text-ink-3" aria-hidden />
            <span className="text-ink-1 text-[15px] font-extrabold">{t("title", { count })}</span>
          </div>
          <p className="text-ink-2 mt-1 line-clamp-1 text-[12.5px]">
            {context.selfEntity.title}
            {context.selfEntity.meta ? ` · ${context.selfEntity.meta}` : ""}
          </p>
          {context.aiMeta?.summary ? (
            <p className="bg-page text-ink-2 mt-2.5 line-clamp-3 rounded-xl px-3 py-2.5 text-[12.5px] leading-[1.6]">
              {context.aiMeta.summary}
            </p>
          ) : null}
        </header>
        <SnapSheet.Scroll className="px-4 pt-2 pb-8">
          {count === 0 ? (
            <div className="py-12 text-center">
              <p className="text-ink-3 text-sm">{t("empty")}</p>
            </div>
          ) : (
            <>
              {context.sources.length > 0 ? (
                <section>
                  <SectionHeader label={t("section.sources")} count={context.sources.length} />
                  {context.sources.map(item => (
                    <ContextNodeRow
                      key={`source:${item.kind}:${item.nodeId}`}
                      item={item}
                      onOpen={openNode}
                    />
                  ))}
                </section>
              ) : null}
              {context.links.length > 0 ? (
                <section>
                  <SectionHeader label={t("section.links")} count={context.links.length} />
                  {context.links.map(link => (
                    <ContextLinkRow
                      key={`link:${link.entity.kind}:${link.entity.id}`}
                      link={link}
                      onOpen={openEntity}
                    />
                  ))}
                </section>
              ) : null}
              {context.backlinks.length > 0 ? (
                <section>
                  <SectionHeader label={t("section.backlinks")} count={context.backlinkTotal} />
                  {context.backlinks.map(backlink => (
                    <ContextBacklinkRow
                      key={`backlink:${backlink.source.kind}:${backlink.source.id}`}
                      backlink={backlink}
                      onOpen={openEntity}
                    />
                  ))}
                </section>
              ) : null}
              {projections.length > 0 ? (
                <section>
                  <SectionHeader label={t("section.projections")} count={projections.length} />
                  {context.projections.map(entity => (
                    <ContextEntityRow
                      key={`projection:${entity.kind}:${entity.id}`}
                      entity={entity}
                      onOpen={openEntity}
                    />
                  ))}
                  {context.notebookProjections.map(item => (
                    <ContextNodeRow
                      key={`notebook:${item.kind}:${item.nodeId}`}
                      item={item}
                      onOpen={openNode}
                    />
                  ))}
                </section>
              ) : null}
              {context.derived.length > 0 ? (
                <section>
                  <SectionHeader label={t("section.derived")} count={context.derived.length} />
                  {context.derived.map(item => (
                    <ContextNodeRow
                      key={`derived:${item.kind}:${item.nodeId}`}
                      item={item}
                      onOpen={openNode}
                    />
                  ))}
                </section>
              ) : null}
              {context.usages.length > 0 ? (
                <section>
                  <SectionHeader label={t("section.usages")} count={context.usages.length} />
                  {context.usages.map(usage => (
                    <ContextNodeRow key={usage.key} item={usage} onOpen={openNode} />
                  ))}
                </section>
              ) : null}
              {context.pluginLinks.length > 0 ? (
                <section>
                  <SectionHeader
                    label={t("section.pluginLinks")}
                    count={context.pluginLinks.length}
                  />
                  {context.pluginLinks.map(entity => (
                    <ContextEntityRow
                      key={`plugin-link:${entity.id}`}
                      entity={entity}
                      onOpen={openEntity}
                    />
                  ))}
                </section>
              ) : null}
            </>
          )}
        </SnapSheet.Scroll>
      </>
    </SnapSheet>
  );
}

export default ContextSheet;
