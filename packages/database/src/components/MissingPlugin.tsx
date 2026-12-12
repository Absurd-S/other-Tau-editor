import { cn } from "@tau/ui";
import type { CellPlugin } from "../types";
import { useDatabaseI18n } from "../i18n";
import { TABLE_CELL_SLOT_CLASS } from "../views/TableView/cellLayout";

const MissingPluginRenderer: CellPlugin<unknown>["Renderer"] = ({ column }) => {
  const { t } = useDatabaseI18n();
  return (
    <div className={cn(TABLE_CELL_SLOT_CLASS, "overflow-hidden px-2")}>
      <span className="text-ink-3 text-tau-meta truncate">
        {t("plugin.unsupported", { type: column.type })}
      </span>
    </div>
  );
};

export const missingPlugin: CellPlugin<unknown> = {
  type: "unsupported",
  name: "未提供字段插件",
  editable: false,
  Renderer: MissingPluginRenderer,
};
