import useSettingStore, { ESync } from "@/stores/useSettingStore";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { MissingResourceInfo } from "@tau/shared/sync-large-files";
import { useMissingSyncedResource } from "..";

const transport = vi.hoisted(() => ({ inspect: vi.fn(), download: vi.fn() }));
vi.mock("@/commands", () => ({
  inspectMissingResourceFile: transport.inspect,
  downloadSingleResourceFile: transport.download,
}));

it("资源切换后忽略旧诊断回执，当前资源仍能正常显示占位", async () => {
  let reply!: (info: MissingResourceInfo) => void;
  transport.inspect.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        reply = resolve;
      })
  );
  let hook!: ReturnType<typeof useMissingSyncedResource>;
  function Probe({ source }: { source: string }) {
    hook = useMissingSyncedResource(source, { checkOnMount: false });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Probe source="~/.editor/resources/old.pdf" />));
    let request!: ReturnType<typeof hook.inspect>;
    await act(async () => {
      request = hook.inspect();
    });
    await act(async () => root.render(<Probe source={`tau-resource:${"a".repeat(64)}`} />));
    await act(async () => {
      reply({ fileName: "old.pdf", reason: "download-skipped", canDownload: true });
      await request;
    });
    expect(hook.info).toBeNull();
    const current: MissingResourceInfo = {
      fileName: `tau-blob-${"a".repeat(64)}.bin`,
      reason: "download-skipped",
      canDownload: true,
    };
    transport.inspect.mockResolvedValueOnce(current);
    await act(async () => {
      await hook.inspect();
    });
    expect(hook.info).toEqual(current);
  } finally {
    await act(async () => root.unmount());
  }
});

it("白板缺件按所属资料库的文件标识诊断和单独下载，成功后重试原引用", async () => {
  const source = "tau-collab-local:" + crypto.randomUUID();
  const fileName = "tau-blob-" + "b".repeat(64) + ".bin";
  const resolveLibraryReference = async (reference: string) =>
    reference === source ? "tau-resource:" + "b".repeat(64) : undefined;
  const { setting } = useSettingStore.getState();
  const root = createRoot(document.createElement("div"));
  const restored: string[] = [];
  let hook!: ReturnType<typeof useMissingSyncedResource>;
  function Probe() {
    hook = useMissingSyncedResource(source, {
      checkOnMount: true,
      resolveLibraryReference,
      onDownloaded: () => restored.push(source),
    });
    return null;
  }
  try {
    useSettingStore.setState({
      setting: {
        ...setting,
        sync: {
          ...setting.sync,
          active: ESync.Plugin,
          plugin: { id: "example", configurations: { example: {} } },
        },
      },
    });
    transport.inspect.mockImplementationOnce(async (_, name) =>
      name === fileName ? { fileName, reason: "download-skipped", canDownload: true } : null
    );
    transport.download.mockImplementationOnce(async (_, name) => ({ ok: name === fileName }));
    await act(async () => root.render(<Probe />));
    expect(hook.info?.fileName).toBe(fileName);
    await act(async () => {
      await hook.download();
    });
    expect(hook.info).toBeNull();
    expect(restored).toEqual([source]);
  } finally {
    await act(async () => root.unmount());
    useSettingStore.setState({ setting });
  }
});
