import React, { memo } from "react";
import { cn } from "@tau/ui";
import { CellValue, ColumnDef } from "../../../types";
import { TABLE_CELL_SLOT_CLASS } from "../../../views/TableView/cellLayout";
import { numberText } from "../model";

interface NumberRendererProps {
  value: CellValue;
  column: ColumnDef;
}

const NumberRenderer: React.FC<NumberRendererProps> = memo(({ value, column }) => {
  const text = numberText(value, column);

  return (
    <div
      className={cn(
        TABLE_CELL_SLOT_CLASS,
        "overflow-hidden px-2 whitespace-nowrap tabular-nums [[data-table-cell]_&]:justify-end",
        text.startsWith("-") && "text-danger [[data-cell-highlight]_&]:text-inherit"
      )}
    >
      <span className="truncate">{text}</span>
    </div>
  );
});

export default NumberRenderer;
