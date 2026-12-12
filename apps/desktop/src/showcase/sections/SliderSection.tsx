import { useState } from "react";
import { Volume2 } from "lucide-react";
import { Slider, type SliderMark } from "@tau/ui";
import { ApiCard, DocHead, MatrixRow } from "../kit";

const RETENTION_MARKS: SliderMark[] = [
  { value: 75, label: "75%" },
  { value: 85, label: "85%" },
  { value: 90, label: "90% 推荐", highlight: true },
  { value: 97, label: "97%" },
];

const CHAPTER_MARKS: SliderMark[] = [
  { value: 0 },
  { value: 20 },
  { value: 42 },
  { value: 68 },
  { value: 85 },
  { value: 100 },
];

export default function SliderSection() {
  const [basic, setBasic] = useState(65);
  const [compact, setCompact] = useState(52);
  const [retention, setRetention] = useState(90);
  const [volume, setVolume] = useState(64);
  const [committedVolume, setCommittedVolume] = useState(64);
  const [progress, setProgress] = useState(42);

  return (
    <>
      <DocHead
        title="Slider"
        en="slider"
        src="packages/ui"
        duty="滑杆基础件（「浮纸陶环」形制）：原生 input[type=range] 透明覆满 24px 热区承载键盘与读屏语义；轨道消费 bg-track 与 accent，滑钮为暖白实底 + 2px accent 描边，悬停与拖拽不放大不跳动。"
      />
      <MatrixRow name="尺寸与禁用" desc="md（默认）用于表单与设置弹窗；sm 用于弹层与紧凑工具栏">
        <div className="flex w-[320px] flex-col gap-4">
          <div className="flex flex-col gap-1">
            <div className="text-tau-sm flex items-center justify-between">
              <span className="text-ink-2">默认 md（含拖拽气泡）</span>
              <span className="text-accent-text font-semibold tabular-nums">{basic}%</span>
            </div>
            <div className="pt-5">
              <Slider
                value={basic}
                onValueChange={setBasic}
                formatTooltip={v => `${v}%`}
                aria-label="默认滑杆"
              />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <div className="text-tau-sm flex items-center justify-between">
              <span className="text-ink-2">紧凑 sm</span>
              <span className="text-ink-2 tabular-nums">{compact}%</span>
            </div>
            <Slider size="sm" value={compact} onValueChange={setCompact} aria-label="紧凑滑杆" />
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-tau-sm text-ink-3">禁用</span>
            <Slider disabled defaultValue={60} aria-label="禁用滑杆" />
          </div>
        </div>
      </MatrixRow>
      <MatrixRow
        name="刻度与推荐基准"
        desc="marks 在轨道标出微点，highlight 项画竖刻度并高亮文字，点击文字刻度可直接跳值"
      >
        <div className="border-line-1 bg-surface rounded-tau-md flex w-[420px] flex-col gap-2 border p-4">
          <div className="flex items-center justify-between text-[12px]">
            <span className="text-ink-2">期望保留率</span>
            <span className="text-accent-text font-semibold tabular-nums">{retention}%</span>
          </div>
          <div className="pt-5">
            <Slider
              min={75}
              max={97}
              step={1}
              value={retention}
              onValueChange={setRetention}
              marks={RETENTION_MARKS}
              formatTooltip={v => `${v}%`}
              aria-label="期望保留率"
            />
          </div>
        </div>
      </MatrixRow>
      <MatrixRow
        name="紧凑场景 · onValueCommit 与纯刻度点"
        desc="onValueCommit 仅在松手 / 方向键抬起 / 点刻度时触发；无 label 的 marks 只画轨道微点"
      >
        <div className="border-line-1 bg-surface rounded-tau-md flex w-[360px] flex-col gap-4 border p-4">
          <div className="flex flex-col gap-1">
            <div className="text-ink-2 text-tau-sm flex items-center gap-2.5">
              <Volume2 className="size-[15px] shrink-0" strokeWidth={1.75} aria-hidden />
              <Slider
                size="sm"
                value={volume}
                onValueChange={setVolume}
                onValueCommit={setCommittedVolume}
                aria-label="音量"
                className="flex-1"
              />
              <span className="w-9 text-right tabular-nums">{volume}%</span>
            </div>
            <span className="text-ink-3 text-[11px] tabular-nums">
              已提交终值：{committedVolume}%
            </span>
          </div>
          <div className="flex flex-col gap-1">
            <div className="text-ink-3 flex items-center justify-between text-[11.5px]">
              <span>章节进度</span>
              <span className="tabular-nums">{progress}%</span>
            </div>
            <Slider
              size="sm"
              value={progress}
              onValueChange={setProgress}
              marks={CHAPTER_MARKS}
              aria-label="章节进度"
            />
          </div>
        </div>
      </MatrixRow>
      <ApiCard title="API 备忘">
        <table>
          <thead>
            <tr>
              <th>Prop</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <b>value / defaultValue / onValueChange</b>
              </td>
              <td>受控与非受控数值契约；拖拽、键盘调整或点击刻度时实时回调</td>
            </tr>
            <tr>
              <td>
                <b>onValueCommit</b>
              </td>
              <td>指针松手（含移出轨道松手）、方向键抬起或点击刻度时提交最终值</td>
            </tr>
            <tr>
              <td>
                <b>min / max / step</b>
              </td>
              <td>
                区间与步长（默认 <code>0 / 100 / 1</code>）；越界与退化区间自动钳位
              </td>
            </tr>
            <tr>
              <td>
                <b>size</b>
              </td>
              <td>
                <code>md</code>（默认，轨道 4px / 滑钮 16px）| <code>sm</code>（轨道 3px / 滑钮
                14px）
              </td>
            </tr>
            <tr>
              <td>
                <b>marks</b>
              </td>
              <td>
                <code>{"Array<{ value, label?, highlight? }>"}</code>；轨道绘微点，带{" "}
                <code>label</code> 时渲染可点击刻度行
              </td>
            </tr>
            <tr>
              <td>
                <b>formatTooltip</b>
              </td>
              <td>传入后在拖拽或键盘聚焦时于滑钮上方浮现数值气泡，不传则不显示</td>
            </tr>
          </tbody>
        </table>
      </ApiCard>
    </>
  );
}
