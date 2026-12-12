/**
 * 表格单元格布局原语（与 Cell 的 data-table-cell / data-row-height / data-row-multiline 契约同源）。
 * 非表格视图（行详情、看板、分组头、预览）不含上述属性，保持默认自然高度与垂直居中。
 */

/** 自然高度渲染器外壳：统一 22px 首行基准槽，由 Cell 负责紧凑居中与适中/宽松顶对齐 + py-2 */
export const TABLE_CELL_SLOT_CLASS =
  "flex min-h-[22px] w-full items-center [[data-lookup-values]_&]:w-auto [[data-lookup-values]_&]:px-1";

/** 需撑满单元格内容区高度的渲染器外壳（全格点击、悬停提示、相对定位悬浮操作等） */
export const TABLE_CELL_FULL_CLASS =
  "flex min-h-[22px] w-full items-center [[data-table-cell-content]>&]:h-full [[data-table-cell-primary-slot]>&]:h-full [[data-row-multiline]_&]:items-start [[data-lookup-values]_&]:w-auto [[data-lookup-values]_&]:px-1";

/** 单元格编辑态外壳：与展示态保持相同垂直对齐与上下留白，避免进入编辑时跳动 */
export const TABLE_CELL_EDITOR_CLASS =
  "box-border flex h-full w-full items-center [[data-row-multiline]_&]:items-start [[data-row-multiline]_&]:py-2";

/** 多值标签/胶囊列表在适中与宽松行高下自动换行并顶对齐 */
export const TABLE_CELL_WRAP_CLASS =
  "[[data-row-multiline]_&]:flex-wrap [[data-row-multiline]_&]:content-start [[data-row-multiline]_&]:items-start";

/** 胶囊列表紧凑时横向滚动，多行时自然展开，让 Cell 统一裁切并保留角标空间。 */
export const TABLE_CELL_CHIP_VIEWPORT_CLASS =
  "flex h-full w-full items-center overflow-x-auto px-2 py-1 [[data-row-multiline]_&]:h-auto [[data-row-multiline]_&]:items-start [[data-row-multiline]_&]:overflow-visible [[data-row-multiline]_&]:py-0";

/** 22px 胶囊配合 4px 行距，适中与宽松行高分别容纳完整的两行与四行。 */
export const TABLE_CELL_CHIP_LIST_CLASS = `flex min-h-[22px] flex-1 flex-nowrap items-center gap-x-1.5 gap-y-1 [[data-row-multiline]_&]:min-w-0 [[data-row-multiline]_&>*]:max-w-full ${TABLE_CELL_WRAP_CLASS}`;

/** 文本/公式单元格在适中（2 行）与宽松（4 行）行高下自动折行截断 */
export const TABLE_CELL_MULTILINE_TEXT_CLASS =
  "block w-full overflow-hidden text-ellipsis whitespace-nowrap [[data-row-multiline]_&]:max-h-[var(--table-text-max-height,none)] [[data-row-multiline]_&]:leading-[1.45] [[data-row-multiline]_&]:break-words [[data-row-multiline]_&]:whitespace-normal [[data-row-height=medium]_&]:line-clamp-[var(--table-text-lines,2)] [[data-row-height=tall]_&]:line-clamp-[var(--table-text-lines,4)]";

/** 单元格右侧绝对定位悬浮操作：紧凑垂直居中，适中/宽松贴齐 22px 首行中线 */
export const TABLE_CELL_FLOATING_ACTION_CLASS =
  "top-1/2 -translate-y-1/2 [[data-row-multiline]_&]:top-[-1px] [[data-row-multiline]_&]:translate-y-0";
