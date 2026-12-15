import { File as NodeFile } from "node:buffer";
import { expect, it, vi } from "vitest";
import { useSettingsStore } from "@/app/settingsStore";
import { uploadResource } from "@/hooks/useUploadResource";
import { htmlUploadError } from "../html-upload";
import useSettingStore, { EImageBed } from "@/stores/useSettingStore";
import { uploadRemoteResource } from "../resource-upload";
const send = vi.hoisted(() => vi.fn());
vi.mock("@/commands/plugin-local", () => ({ uploadPluginResource: send }));
it("uploadRemote拒绝本地目标，转发当前配置、字节与取消信号", async () => {
  const original = useSettingStore.getState().setting;
  const file = { name: "sample.wav", mimeType: "audio/wav", content: new Uint8Array([0, 255]) };
  const signal = new AbortController().signal;
  try {
    useSettingStore.setState({
      setting: { ...original, imageBed: { ...original.imageBed, active: EImageBed.Local } },
    });
    expect(() => uploadRemoteResource(file, signal)).toThrow("公网地址");
    expect(send).not.toHaveBeenCalled();
    useSettingStore.setState({
      setting: {
        ...original,
        imageBed: {
          ...original.imageBed,
          active: EImageBed.Plugin,
          plugin: { id: "test.upload", configurations: { "test.upload": { prefix: "audio" } } },
        },
      },
    });
    send.mockResolvedValue("https://files.test/audio.wav");
    await expect(uploadRemoteResource(file, signal)).resolves.toBe("https://files.test/audio.wav");
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "test.upload",
        config: { prefix: "audio" },
        file: expect.objectContaining({ content: file.content, mimeType: "audio/wav" }),
      }),
      signal
    );
    expect(send.mock.calls[0][0].file.name).toMatch(/^sample_.*\.wav$/);
  } finally {
    useSettingStore.setState({ setting: original });
  }
});

it("添加 HTML 时上传插件已停用，仍保留原存储并能定位资源设置", async () => {
  const original = useSettingStore.getState().setting;
  const settings = useSettingsStore.getState();
  const target = {
    ...original.imageBed,
    active: EImageBed.Plugin,
    plugin: { id: "missing.upload", configurations: {} },
  };
  try {
    useSettingStore.setState({ setting: { ...original, imageBed: target } });
    send.mockRejectedValueOnce(new Error("资源上传插件未安装或未启用，请在插件中心安装并启用"));
    vi.stubGlobal("File", NodeFile);
    const file = new File(["<main>example</main>"], "example.html", { type: "text/html" });
    const outcome = await uploadResource(file).then(
      () => null,
      error => {
        const failure = htmlUploadError(error);
        if (!failure) throw error;
        return failure;
      }
    );
    if (!outcome) throw new Error("没有可用的上传错误操作");
    outcome.action.onClick();
    expect(useSettingsStore.getState()).toMatchObject({ open: true, section: "imageBed" });
    expect(useSettingStore.getState().setting.imageBed).toEqual(target);
  } finally {
    useSettingStore.setState({ setting: original });
    useSettingsStore.setState(settings);
    vi.unstubAllGlobals();
  }
});
