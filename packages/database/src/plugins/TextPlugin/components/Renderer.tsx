import React, { memo, useRef, useState } from "react";
import { cn, EditText, Tooltip } from "@tau/ui";
import { useMemoizedFn } from "ahooks";
import { CellValue, ColumnDef } from "../../../types";
import {
  TABLE_CELL_FULL_CLASS,
  TABLE_CELL_MULTILINE_TEXT_CLASS,
} from "../../../views/TableView/cellLayout";
import { textFieldModel } from "../model";
interface TextRendererProps {
  value: CellValue;
  column: ColumnDef;
}

const HOVER_DELAY = 1000;
const TextRenderer: React.FC<TextRendererProps> = memo(({ value, column }) => {
  const text = textFieldModel.toText(value, column);
  const [isHovering, setIsHovering] = useState(false);
  const cellRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | null>(null);

  const onMouseLeave = useMemoizedFn(() => {
    if (timer.current) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    setIsHovering(false);
  });

  const onMouseEnter = useMemoizedFn(() => {
    timer.current = window.setTimeout(() => {
      setIsHovering(true);
    }, HOVER_DELAY);
  });

  return (
    <>
      <Tooltip
        open={isHovering}
        onOpenChange={setIsHovering}
        content={
          <EditText
            key={text}
            defaultValue={text}
            contentEditable={false}
            className="max-w-[200px] px-2 py-2"
          />
        }
      >
        <div
          ref={cellRef}
          className={cn(TABLE_CELL_FULL_CLASS, "overflow-hidden px-2")}
          onMouseEnter={onMouseEnter}
          onMouseLeave={onMouseLeave}
        >
          <div className="flex min-h-[22px] w-full min-w-0 items-center">
            <EditText
              key={text}
              defaultValue={text}
              contentEditable={false}
              className={cn(
                "text-ink-1 text-tau-body [[data-cell-highlight]_&]:text-inherit [[data-row-highlight=muted]_&]:text-inherit",
                TABLE_CELL_MULTILINE_TEXT_CLASS
              )}
            />
          </div>
        </div>
      </Tooltip>
    </>
  );
});

export default TextRenderer;
