// 标签 chip 行：按根标签稳定映射到主题 5 色粉彩 token（--tau-tag-1..5），
// 列表项与详情页共用同一套视觉语言；trailing 为行尾附加节点（如「＋ 标签」）。
// 传 onRemove 时 chip 尾随 × 删除按钮，传原始 tag 串。

import { useMobileI18n } from "../../services/i18n-react";
import type { ReactNode } from "react";
import { X } from "lucide-react";
import { normalizeTagName, tagToneVars } from "../../components/tagTone";

type TagChipsProps = {
  tags: string[];
  className?: string;
  variant?: "flat" | "soft";
  trailing?: ReactNode;
  onRemove?: (tag: string) => void;
};

function TagChips({ tags, className, variant, trailing, onRemove }: TagChipsProps) {
  const { t } = useMobileI18n();
  if (tags.length === 0 && !trailing) {
    return null;
  }
  const radiusClass = variant === "soft" ? "rounded-[8px]" : "rounded-full";
  return (
    <div className={`flex flex-wrap gap-1.5 ${className ?? ""}`}>
      {tags.map(tag => {
        const label = normalizeTagName(tag);
        if (!label) {
          return null;
        }
        const tone = tagToneVars(label);
        return (
          <span
            key={tag}
            className={`inline-flex items-center gap-[5px] ${radiusClass} text-tau-micro px-2.5 py-[3.5px] font-semibold`}
            style={{
              background: tone.soft,
              color: tone.color,
            }}
          >
            <span
              className="h-[5.5px] w-[5.5px] shrink-0 rounded-full"
              style={{ background: tone.color }}
              aria-hidden="true"
            />
            {label}
            {onRemove ? (
              <button
                type="button"
                aria-label={t("tags.remove", { tag: label })}
                // 阻止 pointerdown 默认行为，避免内联输入框先失焦（失焦即提交并退出编辑态，× 会被卸载导致点击丢失）
                onPointerDown={event => event.preventDefault()}
                onClick={() => onRemove(tag)}
                className="active:bg-hover -mr-1 inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full opacity-75"
              >
                <X size={11} strokeWidth={3} />
              </button>
            ) : null}
          </span>
        );
      })}
      {trailing}
    </div>
  );
}

export default TagChips;
