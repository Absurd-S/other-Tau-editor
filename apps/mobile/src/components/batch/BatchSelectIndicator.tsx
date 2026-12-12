// 多选态圆形勾选指示器：未选中采用透明细描边（绝不使用刺眼白方块），选中采用暖陶土实心 + 反色勾。

import { Check } from "lucide-react";

export function BatchSelectIndicator({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`grid h-[21px] w-[21px] shrink-0 place-items-center rounded-full transition-colors duration-150 ${
        checked ? "bg-accent text-ink-inverse" : "border-ink-3/70 border-[1.5px] bg-transparent"
      }`}
    >
      {checked ? <Check size={12.5} strokeWidth={2.7} /> : null}
    </span>
  );
}
