import type { ReactNode } from "react";

export function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-4">
      <h2 className="text-ink-1 px-1 text-[16.5px] font-extrabold">{title}</h2>
      <div className="list-group">{children}</div>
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
  icon: React.ReactNode;
  label: string;
  value?: string;
  /** danger 用于提示异常（如 MCP 连接失败） */
  valueTone?: "muted" | "danger";
  badge?: React.ReactNode;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="list-item w-full gap-3 text-left"
      disabled={!onClick}
    >
      {icon}
      <span className="text-ink-1 flex-1 text-[14px] font-medium">{label}</span>
      <span className="flex max-w-[55%] items-center gap-1.5">
        {badge}
        {value && (
          <span
            className={`truncate text-[12.5px] ${valueTone === "danger" ? "text-danger" : "text-ink-3"}`}
          >
            {value}
          </span>
        )}
        {onClick && <span className="text-ink-3">›</span>}
      </span>
    </button>
  );
}
