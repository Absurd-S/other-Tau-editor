/** Slider 的原生 range 语义、边界钳位、拖拽/键盘提交、刻度跳转与禁用拦截契约。 */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Slider } from "../Slider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function render(ui: ReactNode): { root: Root; container: HTMLElement; cleanup: () => void } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(ui));
  return {
    root,
    container,
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function setRangeValue(input: HTMLInputElement, value: number) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function getRangeInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[type="range"]');
  if (!input) throw new Error("未找到 range input");
  return input;
}

describe("Slider", () => {
  let cleanups: Array<() => void> = [];
  afterEach(() => {
    cleanups.forEach(fn => fn());
    cleanups = [];
  });

  it("非受控输入按区间钳位，并在拖拽松手或方向键松开时才触发 onValueCommit", () => {
    const onValueChange = vi.fn();
    const onValueCommit = vi.fn();
    const h = render(
      <Slider
        min={75}
        max={97}
        step={1}
        defaultValue={90}
        aria-label="期望保留率"
        onValueChange={onValueChange}
        onValueCommit={onValueCommit}
      />
    );
    cleanups.push(h.cleanup);

    const input = getRangeInput(h.container);
    expect(input.value).toBe("90");
    expect(input.getAttribute("aria-label")).toBe("期望保留率");

    // 开始拖拽 → 过程中只触发 onValueChange，不提前 commit
    act(() => {
      input.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    setRangeValue(input, 93);
    expect(onValueChange).toHaveBeenCalledWith(93);
    expect(onValueCommit).not.toHaveBeenCalled();

    // 指针在滑杆外松手（window pointerup）→ 提交最新值
    act(() => {
      window.dispatchEvent(new Event("pointerup"));
    });
    expect(onValueCommit).toHaveBeenCalledTimes(1);
    expect(onValueCommit).toHaveBeenCalledWith(93);

    // Tab 键抬起不应误提交，方向键抬起应提交
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keyup", { key: "Tab", bubbles: true }));
    });
    expect(onValueCommit).toHaveBeenCalledTimes(1);

    setRangeValue(input, 94);
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", bubbles: true }));
    });
    expect(onValueCommit).toHaveBeenCalledTimes(2);
    expect(onValueCommit).toHaveBeenLastCalledWith(94);
  });

  it("点击刻度标记同时更新并提交值；禁用态阻断刻度跳转", () => {
    const onValueChange = vi.fn();
    const onValueCommit = vi.fn();
    const h = render(
      <Slider
        min={75}
        max={97}
        value={85}
        onValueChange={onValueChange}
        onValueCommit={onValueCommit}
        marks={[
          { value: 75, label: "75%" },
          { value: 90, label: "90% 推荐", highlight: true },
          { value: 97, label: "97%" },
        ]}
      />
    );
    cleanups.push(h.cleanup);

    const recBtn = [...h.container.querySelectorAll("button")].find(b =>
      b.textContent?.includes("90%")
    );
    if (!recBtn) throw new Error("未找到 90% 刻度按钮");
    act(() => {
      recBtn.click();
    });
    expect(onValueChange).toHaveBeenCalledWith(90);
    expect(onValueCommit).toHaveBeenCalledWith(90);
    // 受控模式外部未改 value 时，DOM 值保持 85
    expect(getRangeInput(h.container).value).toBe("85");

    // 禁用态下刻度按钮不可触发
    const onDisabledChange = vi.fn();
    const h2 = render(
      <Slider
        disabled
        min={0}
        max={100}
        defaultValue={50}
        onValueChange={onDisabledChange}
        marks={[{ value: 80, label: "80%" }]}
      />
    );
    cleanups.push(h2.cleanup);
    const disabledMark = h2.container.querySelector("button");
    if (!disabledMark) throw new Error("未找到禁用刻度按钮");
    expect(disabledMark.disabled).toBe(true);
    act(() => {
      disabledMark.click();
    });
    expect(onDisabledChange).not.toHaveBeenCalled();
  });

  it("越界值与退化区间（max <= min）安全钳位而不产出 NaN", () => {
    const h = render(<Slider min={10} max={20} value={999} />);
    cleanups.push(h.cleanup);
    expect(getRangeInput(h.container).value).toBe("20");

    const h2 = render(<Slider min={5} max={5} value={10} />);
    cleanups.push(h2.cleanup);
    expect(getRangeInput(h2.container).value).toBe("5");
  });
});
