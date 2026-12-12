import React, { memo } from "react";
import { cn, EditText } from "@tau/ui";
import { CellValue, ColumnDef } from "../../types";
import { TABLE_CELL_EDITOR_CLASS } from "../../views/TableView/cellLayout";

interface LinkEditorProps {
  value: CellValue;
  column: ColumnDef;
  onCellValueChange: (newValue: CellValue) => void;
  onFinishEdit: (restoreFocus?: boolean) => void;
}

const LinkEditor: React.FC<LinkEditorProps> = memo(({ value, onCellValueChange, onFinishEdit }) => {
  return (
    <div className={cn("relative min-h-10", TABLE_CELL_EDITOR_CLASS)}>
      <EditText
        defaultValue={value?.toString() || ""}
        onChange={onCellValueChange}
        onBlur={onFinishEdit}
        onPressEnter={() => onFinishEdit(true)}
        contentEditable={true}
        defaultFocus={true}
        className="text-tau-body flex min-h-[22px] w-full items-center px-2"
        isSlateEditor
      />
    </div>
  );
});

export default LinkEditor;
