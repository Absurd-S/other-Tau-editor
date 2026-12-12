import React, { memo } from "react";
import { cn } from "@tau/ui";
import { CellValue, ColumnDef, SelectOption } from "../../../types";
import { TABLE_CELL_SLOT_CLASS, TABLE_CELL_WRAP_CLASS } from "../../../views/TableView/cellLayout";
import SelectList from "../../../views/TableView/components/SelectList";

interface RendererProps {
  value: CellValue;
  column: ColumnDef;
  theme: "light" | "dark";
}

const Renderer: React.FC<RendererProps> = memo(({ value, column }) => {
  if (!value) return null;

  const config = column.config as { options: SelectOption[] };
  const values = Array.isArray(value) ? value : [value];

  const options = config?.options;
  if (options && Array.isArray(options)) {
    const coloredOptions: SelectOption[] = [];

    values.forEach(val => {
      const option = options.find(opt => opt.id === val);
      if (option) {
        if ((option as SelectOption).color) {
          coloredOptions.push(option);
        }
      }
    });

    return (
      <div className={cn(TABLE_CELL_SLOT_CLASS, "px-2")}>
        {coloredOptions.length > 0 && (
          <SelectList options={coloredOptions} className={TABLE_CELL_WRAP_CLASS} />
        )}
      </div>
    );
  }

  return null;
});

export default Renderer;
