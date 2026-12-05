import { mobileLocaleSource } from "../../../../services/i18n";
import { afterEach, expect, it, vi } from "vitest";
import { createEditor, Transforms, type Descendant, type Element } from "slate";
import { withHistory } from "slate-history";
import {
  cancelEditorRecording,
  finishEditorRecording,
  getRecordingState,
  startEditorRecording,
} from "../recordingSession";
import { persistRecording } from "../recordingPersistence";
import { replaceLocalLibrary, setActiveDatabase } from "../../../../services/database-runtime";

const native = vi.hoisted(() => ({
  startRecording: vi.fn<(...args: unknown[]) => Promise<{ id: string }>>(async () => ({
    id: "recording-id",
  })),
  stopRecording: vi.fn(async () => ({
    src: "~/.editor/resources/recording.m4a",
    durationMs: 2000,
    sizeBytes: 16000,
  })),
  cancelRecording: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  discardRecording: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));
vi.mock("../../../../services/recording", () => native);
const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), {
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  })
);
vi.mock("../../../../components/toast", () => ({ toast }));

afterEach(async () => {
  await cancelEditorRecording();
  setActiveDatabase("");
  mobileLocaleSource.setLocale("zh-CN");
  vi.clearAllMocks();
});

const paragraph = (text: string) => ({
  type: "paragraph" as const,
  children: [{ type: "formatted" as const, text }],
});
const reference = "tau-collab-local:00000000-0000-0000-0000-000000000000";

it("录音开始与正文收尾期间拒绝切库，原录音保存完成后允许重试", async () => {
  setActiveDatabase("recording-library");
  let start!: (value: { id: string }) => void;
  native.startRecording.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        start = resolve;
      })
  );
  let finish!: () => void;
  let enterFlush!: () => void;
  const savingEntered = new Promise<void>(resolve => {
    enterFlush = resolve;
  });
  const editor = createEditor();
  editor.children = [paragraph("原文")];
  const starting = startEditorRecording({
    editor,
    document: "original-document",
    documentTitle: "原文",
    onPermissionDenied: vi.fn(),
    persistence: {
      prepareResource: async () => reference,
      flush: () =>
        new Promise<void>(resolve => {
          finish = resolve;
          enterFlush();
        }),
    },
  });
  let replaced = false;
  const replace = () =>
    replaceLocalLibrary("recording-library", async () => {
      replaced = true;
    });
  await expect(replace()).rejects.toThrow("先完成当前录音");
  expect(replaced).toBe(false);
  expect(getRecordingState()?.phase).toBe("starting");
  start({ id: "original-recording" });
  await starting;
  await expect(replace()).rejects.toThrow("先完成当前录音");
  const saving = finishEditorRecording();
  await savingEntered;
  expect(getRecordingState()?.phase).toBe("saving");
  await expect(replace()).rejects.toThrow("先完成当前录音");
  expect(replaced).toBe(false);
  finish();
  await saving;
  await replace();
  expect(replaced).toBe(true);
  expect(getRecordingState()).toBeNull();
});

it.each([false, true])(
  "录音写入映射后的引用，保存完成前不删除找回旁注（替换：%s）",
  async replace => {
    const editor = withHistory(createEditor());
    editor.isVoid = node => node.type === "audio";
    editor.children = [
      replace
        ? { type: "audio", src: "old.mp3", title: "自定义标题", children: [{ text: "" }] }
        : paragraph("正文"),
      paragraph("后续编辑"),
    ] as Descendant[];
    Transforms.select(editor, { path: [1, 0], offset: 2 });
    const selection = editor.selection;
    let saved: () => void = vi.fn();
    const persistence = {
      prepareResource: vi.fn(async () => reference),
      flush: vi.fn(
        () =>
          new Promise<void>(resolve => {
            saved = resolve;
          })
      ),
    };
    await startEditorRecording({
      editor,
      document: "content:1",
      documentTitle: "正文",
      persistence,
      replace: replace ? { element: editor.children[0] as Element, path: [0] } : undefined,
      onPermissionDenied: vi.fn(),
    });
    const finishing = finishEditorRecording();
    await vi.waitFor(() => expect(persistence.flush).toHaveBeenCalledOnce());
    expect(persistence.prepareResource).toHaveBeenCalledWith("~/.editor/resources/recording.m4a");
    expect(native.discardRecording).not.toHaveBeenCalled();
    const block = editor.children[replace ? 0 : 2];
    expect(block).toMatchObject({ type: "audio", src: reference });
    if (replace) expect(block).toMatchObject({ title: "自定义标题" });
    expect(editor.selection).toEqual(selection);
    const savingState = getRecordingState();
    for (const locale of ["en-US", "zh-TW"] as const) {
      mobileLocaleSource.setLocale(locale);
      expect(getRecordingState()).toBe(savingState);
      expect(finishEditorRecording()).toBe(finishing);
      expect(native.startRecording).toHaveBeenCalledTimes(1);
      expect(native.stopRecording).toHaveBeenCalledTimes(1);
      expect(native.discardRecording).not.toHaveBeenCalled();
      expect(editor.selection).toEqual(selection);
      expect(block).toMatchObject({
        title: replace ? "自定义标题" : native.startRecording.mock.calls[0][1],
      });
    }
    saved();
    await finishing;
    expect(native.discardRecording).toHaveBeenCalledWith("recording-id");
    expect(getRecordingState()).toBeNull();
  }
);

it("正文保存失败保留找回旁注", async () => {
  const editor = createEditor();
  editor.children = [paragraph("正文")] as Descendant[];
  await startEditorRecording({
    editor,
    document: "content:1",
    documentTitle: "正文",
    onPermissionDenied: vi.fn(),
    persistence: {
      prepareResource: async () => reference,
      flush: async () => {
        throw new Error("disk full");
      },
    },
  });
  await finishEditorRecording();
  expect(native.discardRecording).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("可以找回"));
});

it("找回录音的正文保存失败也保留旁注", async () => {
  const write = vi.fn();
  await expect(
    persistRecording(
      {
        prepareResource: async () => reference,
        flush: async () => {
          throw new Error("disk full");
        },
      },
      "recovery-id",
      "local.m4a",
      write
    )
  ).rejects.toThrow("disk full");
  expect(write).toHaveBeenCalledWith(reference);
  expect(native.discardRecording).not.toHaveBeenCalled();
});

it("附件导入确认前不插入录音，失败保留找回旁注并能准确重试", async () => {
  let accept: ((value: string) => void) | undefined;
  const prepare = vi.fn(
      () =>
        new Promise<string>(resolve => {
          accept = resolve;
        })
    ),
    write = vi.fn(() => "node"),
    flush = vi.fn(async () => undefined);
  const pending = persistRecording(
    { prepareResource: prepare, flush },
    "recording-id",
    "local.m4a",
    write
  );
  await Promise.resolve();
  expect(write).not.toHaveBeenCalled();
  expect(flush).not.toHaveBeenCalled();
  expect(native.discardRecording).not.toHaveBeenCalled();
  if (!accept) throw new Error("import not started");
  accept(reference);
  expect(await pending).toBe("node");
  expect(write).toHaveBeenCalledWith(reference);
  expect(native.discardRecording).toHaveBeenCalledWith("recording-id");
  native.discardRecording.mockClear();
  write.mockClear();
  await expect(
    persistRecording(
      {
        prepareResource: async () => {
          throw new Error("resource rollback");
        },
        flush,
      },
      "retry-recording",
      "local.m4a",
      write
    )
  ).rejects.toThrow("resource rollback");
  expect(write).not.toHaveBeenCalled();
  expect(native.discardRecording).not.toHaveBeenCalled();
});
