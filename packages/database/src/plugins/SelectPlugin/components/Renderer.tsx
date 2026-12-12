import React, { memo } from "react";
import { cn } from "@tau/ui";
import { CellValue, ColumnDef, SelectOption } from "../../../types";
import { TABLE_CELL_SLOT_CLASS } from "../../../views/TableView/cellLayout";
import SelectList from "../../../views/TableView/components/SelectList";

interface RendererProps {
  value: CellValue;
  column: ColumnDef;
  theme: "light" | "dark";
}

const Renderer: React.FC<RendererProps> = memo(({ value, column }) => {
  if (!value) {
    return null;
  }

  const config = column.config as { options: SelectOption[] };

  // 查找匹配的选项
  if (config?.options && Array.isArray(config.options)) {
    const option = config.options.find(opt => opt.id === value);

    if (option) {
      const label = option.name;
      const color = option.color;

      if (color) {
        return (
          <div className={cn(TABLE_CELL_SLOT_CLASS, "px-2")}>
            <SelectList options={[option]} />
          </div>
        );
      }

      return (
        <div className={cn(TABLE_CELL_SLOT_CLASS, "overflow-hidden px-2")}>
          <span className="truncate">{label}</span>
        </div>
      );
    }
  }

  return null;
});

export default Renderer;
