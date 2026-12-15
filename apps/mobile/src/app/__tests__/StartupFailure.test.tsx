import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import shell from "../locales/shell.zh-CN.json";
import common from "../../locales/zh-CN.json";
import { StartupCodeFailure, StartupFailure } from "../StartupFailure";
import { mobileLocaleSource } from "../../services/i18n";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
async function mount(node: ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(node));
  return container;
}
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.unstubAllGlobals();
  container?.remove();
  root = null;
  container = null;
  mobileLocaleSource.setLocale("zh-CN");
});

it("展示失败原因与原始错误，点重试回调", async () => {
  const onRetry = vi.fn();
  const view = await mount(
    <StartupFailure
      message="setting.json 格式无效，请检查配置"
      detail="SETTING_INVALID: 设置写入状态不可用"
      onRetry={onRetry}
    />
  );
  const alert = view.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Tau 没能完成启动");
  expect(alert?.textContent).toContain("setting.json 格式无效");
  expect(alert?.textContent).toContain("设置写入状态不可用");
  const retry = [...view.querySelectorAll("button")].find(item =>
    item.textContent?.includes("重试")
  );
  await act(async () => retry?.click());
  expect(onRetry).toHaveBeenCalledTimes(1);
});

it("原始错误与说明相同时不重复展示", async () => {
  const view = await mount(
    <StartupFailure
      message="读取设置或打开数据库失败"
      detail="读取设置或打开数据库失败"
      onRetry={vi.fn()}
    />
  );
  expect(view.textContent?.match(/读取设置或打开数据库失败/g)).toHaveLength(1);
});

it("失败后切换语言保留原始诊断与同一个重试动作", async () => {
  const onRetry = vi.fn();
  const detail = "external: 原始诊断 /private/path";
  const view = await mount(<StartupCodeFailure code="UNKNOWN" detail={detail} onRetry={onRetry} />);
  const retry = view.querySelector("button");
  expect(retry).not.toBeNull();
  for (const locale of ["en-US", "zh-TW"] as const) {
    await act(async () => mobileLocaleSource.setLocale(locale));
    expect(view.querySelector("button")).toBe(retry);
    expect(view.textContent).toContain(detail);
    expect(onRetry).not.toHaveBeenCalled();
  }
  await act(async () => retry?.click());
  expect(onRetry).toHaveBeenCalledTimes(1);
});

it("取消上传不发送反馈，确认后携带日志直接提交，失败重试复用请求 ID 且仍可重试启动", async () => {
  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, reason: "network", message: "网络连接超时" })
    .mockResolvedValueOnce({ ok: true, id: "fb-startup-1" });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const onRetry = vi.fn();
  const detail = "Query returned no rows";
  const view = await mount(<StartupCodeFailure code="UNKNOWN" detail={detail} onRetry={onRetry} />);
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(
      item => item.textContent === label
    );
    if (!button) throw new Error(label);
    await act(async () => button.click());
  };

  await click(shell["startup.uploadFeedback"]);
  await click(common["common.cancel"]);
  expect(invoke).not.toHaveBeenCalled();

  await click(shell["startup.uploadFeedback"]);
  await click(shell["startup.confirmUpload"]);
  expect(invoke).toHaveBeenCalledTimes(1);
  const [cmd1, payload1] = invoke.mock.calls[0] as [
    string,
    {
      input: {
        kind: string;
        message: string;
        includeLogs: boolean;
        includeContext: boolean;
        clientRequestId: string;
      };
    },
  ];
  expect(cmd1).toBe("app_feedback_submit");
  expect(payload1.input.kind).toBe("bug");
  expect(payload1.input.includeLogs).toBe(true);
  expect(payload1.input.includeContext).toBe(true);
  expect(payload1.input.message).toContain(detail);
  expect(view.querySelector('[role="status"]')?.textContent).toContain("网络连接超时");
  expect(view.textContent).toContain(detail);
  expect(onRetry).not.toHaveBeenCalled();

  // 重试上传应复用同一个 clientRequestId 实现幂等去重
  await click(shell["startup.uploadFeedback"]);
  await click(shell["startup.confirmUpload"]);
  expect(invoke).toHaveBeenCalledTimes(2);
  const [, payload2] = invoke.mock.calls[1] as [string, { input: { clientRequestId: string } }];
  expect(payload2.input.clientRequestId).toBe(payload1.input.clientRequestId);
  expect(view.querySelector('[role="status"]')?.textContent).toContain(shell["startup.uploadSent"]);

  await click(shell["action.retry"]);
  expect(onRetry).toHaveBeenCalledTimes(1);
});
