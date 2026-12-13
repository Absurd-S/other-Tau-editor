import { pluginTranslator, usePluginI18n } from "../i18n";
import { cn } from "@tau/ui";
const t = pluginTranslator.t;

/** 详情页分段标签：文字 + 下划线，滚动时吸顶；面板由调用方以 `${idPrefix}-panel-${key}` 标识。 */
export function DetailTabs<Key extends string>({
  idPrefix,
  items,
  value,
  onChange,
}: {
  idPrefix: string;
  items: readonly { key: Key; label: string; dot?: boolean }[];
  value: Key;
  onChange: (key: Key) => void;
}) {
  usePluginI18n();
  return (
    <div className="bg-page sticky top-0 z-10 py-3">
      <div
        role="tablist"
        aria-label={t("detail.title")}
        className="setting-group grid gap-1 p-1"
        style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
      >
        {items.map(item => {
          const active = item.key === value;
          return (
            <button
              key={item.key}
              type="button"
              role="tab"
              id={`${idPrefix}-tab-${item.key}`}
              aria-selected={active}
              aria-controls={`${idPrefix}-panel-${item.key}`}
              tabIndex={active ? 0 : -1}
              onClick={() => onChange(item.key)}
              className={cn(
                "inline-flex h-8 min-w-0 items-center justify-center gap-1 rounded-[11px] px-2 text-[13px] whitespace-nowrap transition-colors",
                active ? "bg-accent-soft text-accent-text font-semibold" : "text-ink-2 font-medium"
              )}
            >
              <span className="truncate">{item.label}</span>
              {item.dot && (
                <span aria-hidden className="bg-accent size-1.5 shrink-0 rounded-full" />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
