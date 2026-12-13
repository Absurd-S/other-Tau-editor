import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nRuntimeProvider } from "@tau/i18n/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SettingCompat } from "../../../../types";
import { RouterProvider, definePage } from "../../../../router";
import { mobileI18n, mobileLocaleSource } from "../../../../services/i18n";
import { useCollaborationStore } from "../../../collaboration/core/store";
import { CollaborationSection } from "../CollaborationSection";
import { syncTranslator } from "../../sync/i18n";
import { DeviceNameRow } from "../../sync/DeviceNameRow";
import { mobileDeviceName } from "../../../../services/device-name";

const mocks = vi.hoisted(() => {
  const setting: SettingCompat = {
    database: { active: "original.db", databases: [] },
    imageBed: { active: "local", enableCompression: false, local: { path: "resources" } },
    sync: { active: "none" },
    collaboration: { nickname: "用户原始昵称", customMetadata: "raw-original" },
  };
  return {
    saveDeviceName: vi.fn(),
    retain: vi.fn(),
    release: vi.fn(),
    start: vi.fn(),
    presentError: vi.fn(),
    setting,
  };
});
vi.mock("../../../collaboration/core/manager", () => ({ collaborationManager: mocks }));
vi.mock("../../../../app/AppContext", () => ({
  useAppContext: () => ({
    syncSettings: { safeSetting: mocks.setting, saveDeviceName: mocks.saveDeviceName },
    presentError: mocks.presentError,
  }),
}));
definePage({ key: "collaboration-settings-locale-root", params: {}, component: () => null });
let host: HTMLDivElement;
let root: Root;
const locales = ["zh-TW", "en-US"] as const;
const byText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    button => button.textContent?.trim() === text
  );
const deferred = () => {
  let resolve!: () => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};
const render = async (deviceName = mobileDeviceName(mocks.setting)) => {
  await act(async () =>
    root.render(
      <I18nRuntimeProvider runtime={mobileI18n}>
        <RouterProvider rootKey="collaboration-settings-locale-root">
          <CollaborationSection />
          <div data-device-settings>
            <DeviceNameRow name={deviceName} />
          </div>
        </RouterProvider>
      </I18nRuntimeProvider>
    )
  );
  await act(async () => vi.waitFor(() => expect(mocks.start).toHaveBeenCalledOnce()));
};
const edit = async (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
beforeEach(() => {
  vi.clearAllMocks();
  mobileLocaleSource.setLocale("zh-CN");
  mocks.setting = {
    ...mocks.setting,
    collaboration: { nickname: "用户原始昵称", customMetadata: "raw-original" },
  };
  mocks.start.mockResolvedValue(undefined);
  mocks.saveDeviceName.mockResolvedValue(undefined);
  useCollaborationStore.setState({
    status: "ready",
    deviceId: "device-original",
    sessions: [],
    requests: [],
    notices: [],
    error: undefined,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  mobileLocaleSource.setLocale("zh-CN");
});

it("本机名称草稿和在途提交跨语言保留，保存时不重连协作", async () => {
  const pending = deferred();
  mocks.saveDeviceName.mockReturnValue(pending.promise);
  await render();
  await act(async () =>
    host.querySelector<HTMLElement>('[data-device-settings] [role="button"]')?.click()
  );
  const input = document.querySelector("input");
  if (!input) throw new Error("nickname input missing");
  await edit(input, "  未提交的新昵称  ");
  input.focus();
  input.setSelectionRange(2, 5);
  for (const locale of locales) {
    await act(async () => mobileLocaleSource.setLocale(locale));
    expect(document.querySelector("input")).toBe(input);
    expect(input.value).toBe("  未提交的新昵称  ");
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
    expect(mocks.saveDeviceName).not.toHaveBeenCalled();
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith({ nickname: "用户原始昵称" });
    expect(mocks.retain).toHaveBeenCalledOnce();
    expect(mocks.release).not.toHaveBeenCalled();
  }
  await act(async () => byText(syncTranslator.t("deviceName.save"))?.click());
  expect(mocks.saveDeviceName).toHaveBeenCalledExactlyOnceWith("未提交的新昵称");
  const original = mocks.setting;
  for (const locale of locales) {
    await act(async () => mobileLocaleSource.setLocale(locale));
    expect(document.querySelector("input")).toBe(input);
    expect(input.value).toBe("  未提交的新昵称  ");
    expect(byText(syncTranslator.t("deviceName.saving"))?.disabled).toBe(true);
    expect(mocks.saveDeviceName).toHaveBeenCalledOnce();
    expect(mocks.setting).toBe(original);
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.release).not.toHaveBeenCalled();
  }
  await act(async () => pending.resolve());
  await vi.waitFor(() => expect(document.querySelector("input")).toBeNull());
});

it("默认昵称保持身份原文，失败保留原诊断与草稿而不写设置或重复请求", async () => {
  mocks.setting = { ...mocks.setting, collaboration: {} };
  const pending = deferred();
  mocks.saveDeviceName.mockReturnValue(pending.promise);
  await render();
  const originalName = mocks.start.mock.calls[0][0].nickname;
  await act(async () =>
    host.querySelector<HTMLElement>('[data-device-settings] [role="button"]')?.click()
  );
  const input = document.querySelector("input");
  if (!input) throw new Error("nickname input missing");
  expect(input.value).toBe(originalName);
  await edit(input, "失败也要保留的原稿");
  await render("外部更新");
  expect(input.value).toBe("失败也要保留的原稿");
  await act(async () => byText(syncTranslator.t("deviceName.save"))?.click());
  const cause = new Error("local write failed");
  await act(async () => pending.reject(cause));
  expect(mocks.presentError).toHaveBeenCalledWith(cause, expect.any(String));
  for (const locale of locales) {
    await act(async () => mobileLocaleSource.setLocale(locale));
    expect(document.querySelector("input")).toBe(input);
    expect(input.value).toBe("失败也要保留的原稿");
    expect(mocks.saveDeviceName).toHaveBeenCalledExactlyOnceWith("失败也要保留的原稿");
    expect(mocks.presentError).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledOnce();
  }
});
