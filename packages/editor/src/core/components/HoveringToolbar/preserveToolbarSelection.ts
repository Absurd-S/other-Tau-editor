import type { MouseEvent } from "react";
import { isTextTarget } from "../../utils/blockKeyTarget";

export function preserveToolbarSelection(event: MouseEvent<HTMLDivElement>) {
  const { button, currentTarget, target } = event;
  // Portal 中的子面板也会沿 React 树冒泡，只保护工具栏自身的选区操作。
  if (button !== 0 || !(target instanceof Element) || !currentTarget.contains(target)) return;
  if (isTextTarget(target) || target.closest("select")) return;
  event.preventDefault();
}
