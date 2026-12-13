import { useEffect, useRef } from "react";
import { useUiDismissRegister } from "@tau/ui";
import type { OverlayBackDismissProps } from "@tau/editor/api";
import { usePageOptional } from "../page/PageProvider";

export function DesktopEditorOverlayDismiss({ open, onDismiss }: OverlayBackDismissProps) {
  // 弹窗/抽屉内的编辑器浮层优先注册到外层模态的关闭边界，确保 Esc 逐层收起而非穿透关窗。
  const uiRegister = useUiDismissRegister();
  const pageRegister = usePageOptional()?.registerOverlayDismiss;
  const register = uiRegister ?? pageRegister;
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  useEffect(() => {
    if (!open || !register) return;
    return register(() => dismissRef.current());
  }, [open, register]);
  return null;
}
