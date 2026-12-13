import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";

export function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="text-ink-2 px-[15px] pb-[7px] text-[12.5px] font-medium">{title}</h2>
      <div className="setting-group">{children}</div>
    </section>
  );
}

export function ListItem({
  icon,
  label,
  value,
  valueTone = "muted",
  badge,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  value?: string;
  /** danger 用于提示异常（如 MCP 连接失败） */
  valueTone?: "muted" | "danger";
  badge?: ReactNode;
  onClick?: () => void;
}) {
  return (
    <button type="button" onClick={onClick} className="setting-row" disabled={!onClick}>
      {icon}
      <span className="text-ink-1 min-w-0 flex-1 truncate text-[15px] font-medium">{label}</span>
      <span className="flex max-w-[55%] shrink-0 items-center gap-1.5">
        {badge}
        {value && (
          <span
            className={`truncate text-[12.5px] ${valueTone === "danger" ? "text-danger" : "text-ink-3"}`}
          >
            {value}
          </span>
        )}
        {onClick && (
          <ChevronRight
            size={15}
            strokeWidth={2}
            className="text-ink-3 shrink-0"
            aria-hidden="true"
          />
        )}
      </span>
    </button>
  );
}
