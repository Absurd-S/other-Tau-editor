import { useDatabaseI18n } from "../../i18n";
import React, { memo } from "react";
import { Sigma } from "lucide-react";
import { cn } from "@tau/ui";
import type { CellPlugin, CellValue, ColumnDef } from "../../types";
import type { FormulaColumnConfig } from "@tau/shared/database-types";
import {
  formatScalar,
  formulaErrorText,
  formulaConfigOf,
  formulaEnumOfColumn,
  formulaTagColor,
  isFormulaCell,
  type Scalar,
} from "../../core/formula";
import { formulaFieldModel } from "./model";
import FormulaConfigPanel, { validateFormulaConfig } from "./ConfigPanel";
import SelectList from "../../views/TableView/components/SelectList";
import {
  TABLE_CELL_MULTILINE_TEXT_CLASS,
  TABLE_CELL_SLOT_CLASS,
} from "../../views/TableView/cellLayout";
import {
  SCALAR_FILTERS,
  compareScalars,
  createScalarFilterEditor,
  derivedScalarOf as scalarOf,
} from "./scalarField";

const outputOf = (column: ColumnDef) => formulaConfigOf(column).output;

const Renderer: React.FC<{ value: CellValue; column: ColumnDef }> = memo(({ value, column }) => {
  const { t } = useDatabaseI18n();
  const error = isFormulaCell(value)
    ? value.diagnostic
      ? formulaErrorText(value.diagnostic, t)
      : value.error
    : undefined;
  const output = outputOf(column);
  const text = error ? "—" : formatScalar(scalarOf(value), output);
  const color = error ? null : formulaTagColor(column, scalarOf(value));
  if (color)
    return (
      <div className={cn(TABLE_CELL_SLOT_CLASS, "px-2")}>
        <SelectList options={[{ id: text, name: text, color }]} />
      </div>
    );
  return (
    <div
      className={cn(
        TABLE_CELL_SLOT_CLASS,
        "text-tau-body overflow-hidden px-2",
        error && "text-ink-3",
        output === "number" && "tabular-nums"
      )}
      title={error}
    >
      <span className={TABLE_CELL_MULTILINE_TEXT_CLASS}>{text}</span>
    </div>
  );
});
Renderer.displayName = "FormulaRenderer";

/**
 * 公式列：值由其他列派生（见 core/formula/derive），只读、不落库。
 * 筛选 / 排序 / 搜索 / 分组按公式结果类型工作。
 */
const FormulaPlugin: CellPlugin<FormulaColumnConfig> = {
  type: formulaFieldModel.type,
  name: "公式",
  editable: false,
  model: formulaFieldModel,
  Renderer,
  Editor: createScalarFilterEditor(outputOf),
  Icon: ({ className }) => <Sigma className={className} />,
  ConfigPanel: FormulaConfigPanel,
  validateConfig: validateFormulaConfig,
  valueType: formulaFieldModel.valueType,
  toScalar: formulaFieldModel.toScalar,
  formatScalar: (value, column) => formatScalar(value, outputOf(column)),
  beforeSave: () => undefined,
  filters: column => SCALAR_FILTERS[outputOf(column) ?? "text"] ?? [],
  sort: ({ a, b, direction, column }) => {
    // 枚举按情况顺序排，与单选按选项顺序一致
    const order = formulaEnumOfColumn(column);
    const rank = (value: Scalar) => {
      const index = order && typeof value === "string" ? order.indexOf(value) : -1;
      return index < 0 ? value : index;
    };
    return compareScalars(rank(scalarOf(a)), rank(scalarOf(b)), direction);
  },
  search: (searchValue, cellValue, column) =>
    Boolean(searchValue) &&
    formatScalar(scalarOf(cellValue), outputOf(column)).includes(searchValue),
  getGroupKey: (row, column) => formatScalar(scalarOf(row[column.id]), outputOf(column)),
};

export default FormulaPlugin;
