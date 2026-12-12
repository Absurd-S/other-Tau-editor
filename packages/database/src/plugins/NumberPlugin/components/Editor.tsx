import React, { memo } from "react";
import { CellValue, ColumnDef } from "../../../types";
import {
  inputToPercent,
  numberAffixes,
  parseNumber,
  percentToInput,
  type NumberFormatConfig,
} from "../utils/numberUtils";
import { cn, EditText } from "@tau/ui";
import { useMemoizedFn, useUnmount } from "ahooks";
import { TABLE_CELL_EDITOR_CLASS } from "../../../views/TableView/cellLayout";

interface NumberEditorProps {
  value: CellValue;
  column: ColumnDef;
  onCellValueChange: (newValue: CellValue) => void;
  onFinishEdit: (restoreFocus?: boolean) => void;
}

/** 编辑显示原值（不带千分位、不按小数位截断）；符号与单位是输入框两侧的固定文字；百分比按百分数输入 */
const NumberEditor: React.FC<NumberEditorProps> = memo(
  ({ value, column, onCellValueChange, onFinishEdit }) => {
    const config = (column.config ?? {}) as NumberFormatConfig;
    const isPercent = config.format === "percent";
    const { prefix, suffix } = numberAffixes(config);

    const initialValue =
      typeof value === "number" ? String(isPercent ? percentToInput(value) : value) : "";

    const handleChange = useMemoizedFn((text: string) => {
      const parsed = parseNumber(text);
      onCellValueChange(parsed !== null && isPercent ? inputToPercent(parsed) : parsed);
    });

    useUnmount(() => {
      onFinishEdit();
    });

    return (
      <div
        className={cn(
          "relative gap-0.5 px-2 tabular-nums [[data-table-cell]_&]:justify-end",
          TABLE_CELL_EDITOR_CLASS
        )}
      >
        {prefix && <span className="text-ink-3 flex h-[22px] shrink-0 items-center">{prefix}</span>}
        <EditText
          defaultFocus={true}
          defaultValue={initialValue}
          contentEditable={true}
          onChange={handleChange}
          onBlur={onFinishEdit}
          onPressEnter={() => onFinishEdit(true)}
          className="flex min-h-[22px] min-w-0 flex-1 items-center [[data-table-cell]_&]:flex-initial [[data-table-cell]_&]:text-right"
          isSlateEditor
        />
        {suffix && <span className="text-ink-3 flex h-[22px] shrink-0 items-center">{suffix}</span>}
      </div>
    );
  }
);

export default NumberEditor;
