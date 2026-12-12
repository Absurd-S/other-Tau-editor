import React, { memo, useRef } from "react";
import { useMemoizedFn } from "ahooks";
import { CellValue, ColumnDef } from "../../../types";
import { EditText } from "@tau/ui";

interface TextEditorProps {
  value: CellValue;
  column: ColumnDef;
  onCellValueChange: (newValue: CellValue) => void;
  onFinishEdit: (restoreFocus?: boolean) => void;
}

const TextEditor: React.FC<TextEditorProps> = memo(({ value, onCellValueChange, onFinishEdit }) => {
  const scrollRef = useRef<HTMLDivElement>(null);

  const handleWheel = useMemoizedFn((e: React.WheelEvent<HTMLDivElement>) => {
    if (scrollRef.current && scrollRef.current.scrollWidth > scrollRef.current.clientWidth) {
      scrollRef.current.scrollLeft += e.deltaY;
    }
  });

  return (
    <div
      className="relative h-full w-full [scrollbar-width:none] overflow-x-auto [&::-webkit-scrollbar]:hidden [[data-row-multiline]_&]:overflow-x-hidden [[data-row-multiline]_&]:overflow-y-auto"
      ref={scrollRef}
      onWheel={handleWheel}
    >
      <EditText
        defaultValue={value?.toString() || ""}
        onChange={onCellValueChange}
        onBlur={onFinishEdit}
        onPressEnter={() => onFinishEdit(true)}
        contentEditable={true}
        defaultFocus={true}
        className="text-tau-body box-border flex h-full w-full items-center px-2 whitespace-nowrap [[data-row-multiline]_&]:block [[data-row-multiline]_&]:h-auto [[data-row-multiline]_&]:min-h-full [[data-row-multiline]_&]:py-2 [[data-row-multiline]_&]:leading-[1.45] [[data-row-multiline]_&]:break-words [[data-row-multiline]_&]:whitespace-pre-wrap"
        isSlateEditor
      />
    </div>
  );
});

export default TextEditor;
