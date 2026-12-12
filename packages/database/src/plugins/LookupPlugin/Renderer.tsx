import React, { memo } from "react";
import { cn } from "@tau/ui";
import type { LookupColumnConfig } from "@tau/shared/database-types";
import type { CellValue, ColumnDef } from "../../types";
import { formatScalar } from "../../core/formula";
import {
  LOOKUP_TYPE,
  RELATION_TYPE,
  isLookupCell,
  lookupConfigOf,
  lookupValueType,
} from "../../core/relations";
import { useDatabaseStore } from "../../hooks";
import { useRelationContext } from "../../RelationHostContext";
import { useDatabaseI18n } from "../../i18n";
import {
  TABLE_CELL_MULTILINE_TEXT_CLASS,
  TABLE_CELL_SLOT_CLASS,
  TABLE_CELL_WRAP_CLASS,
} from "../../views/TableView/cellLayout";
import { useRelationTarget } from "../RelationPlugin/useRelationTarget";

const noop = () => {};
const hasValue = (value: CellValue) =>
  value !== null && value !== undefined && value !== "" && !(Array.isArray(value) && !value.length);

/** 引用配置取到的目标字段定义；关联列或目标字段不存在时为 undefined */
export function useLookupTarget(
  config: Partial<LookupColumnConfig>,
  fallback: ColumnDef
): ColumnDef | undefined {
  const relation = useDatabaseStore(state =>
    state.columns.find(item => item.id === config.relationColumnId && item.type === RELATION_TYPE)
  );
  const target = useRelationTarget(relation ?? fallback);
  if (!relation) return undefined;
  const field = target.table?.columns.find(item => item.id === config.targetColumnId);
  return field?.type === LOOKUP_TYPE ? undefined : field;
}

/** 数值结果的展示：计数为整数，其余沿用目标字段的数值格式 */
export function formatLookupNumber(
  value: number,
  column: ColumnDef,
  target: ColumnDef | undefined,
  formatTarget: ((value: number, column: ColumnDef) => string) | undefined
): string {
  const op = lookupConfigOf(column).op;
  const counting =
    op === "countAll" || op === "countNonEmpty" || op === "countEmpty" || op === "unique";
  if (!counting && target && formatTarget) return formatTarget(value, target);
  return formatScalar(value, "number");
}

const Renderer: React.FC<{ value: CellValue; column: ColumnDef; theme: "light" | "dark" }> = memo(
  ({ value, column, theme }) => {
    const { t } = useDatabaseI18n();
    const { pluginManager } = useRelationContext();
    const target = useLookupTarget(lookupConfigOf(column), column);
    if (!isLookupCell(value) || value.error)
      return (
        <div
          className="h-full w-full"
          title={
            isLookupCell(value) && value.error ? t(`relation.issue.${value.error}`) : undefined
          }
        />
      );
    if (lookupValueType(column) === "number") {
      const formatTarget = target ? pluginManager.getPlugin(target.type)?.formatScalar : undefined;
      return (
        <div
          className={cn(
            TABLE_CELL_SLOT_CLASS,
            "overflow-hidden px-2 tabular-nums [[data-table-cell]_&]:justify-end"
          )}
        >
          <span className="truncate">
            {typeof value.value === "number"
              ? formatLookupNumber(value.value, column, target, formatTarget)
              : ""}
          </span>
        </div>
      );
    }
    const TargetRenderer = target ? pluginManager.getPlugin(target.type)?.Renderer : undefined;
    if (!target || !TargetRenderer)
      return (
        <div className={cn(TABLE_CELL_SLOT_CLASS, "overflow-hidden px-2")}>
          <span className={TABLE_CELL_MULTILINE_TEXT_CLASS}>
            {formatScalar(value.value, "text")}
          </span>
        </div>
      );
    // 原样显示：每个关联行的值用目标字段自己的渲染，多行行高下自动换行
    return (
      <div
        data-lookup-values
        className={cn(
          TABLE_CELL_SLOT_CLASS,
          "flex-nowrap gap-y-1 overflow-hidden px-1",
          TABLE_CELL_WRAP_CLASS
        )}
      >
        {value.values.filter(hasValue).map((item, index) => (
          <div
            key={index}
            className="flex min-h-[22px] max-w-full flex-none items-center [&>*]:px-1"
          >
            <TargetRenderer
              value={pluginManager.transformAfterLoad(target.type, item, target.config)}
              column={target}
              theme={theme}
              readonly
              onCellValueChange={noop}
            />
          </div>
        ))}
      </div>
    );
  }
);
Renderer.displayName = "LookupRenderer";

export default Renderer;
