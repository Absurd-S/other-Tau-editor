import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createEditor, Node } from "slate";
import { expect, it, vi } from "vitest";
import { MobileEditorBottomToolbar } from "../editorToolbar/MobileEditorBottomToolbar";
import { createControllerStub } from "./toolbarControllerStub";
import type { ASRTranscript } from "@tau/asr";

const native = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("../../speechInput/speechService", () => ({
  useSpeechInputService: () => ({ start: native.start }),
  useSpeechUnavailableReason: () => null,
}));

it("编辑器就绪后开麦，完成后新的语音请求可再次录入且不重复消费", async () => {
  const editor = createEditor();
  editor.children = [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }];
  const controller = createControllerStub({ getEditor: () => editor });
  let finish!: (transcript: ASRTranscript) => void;
  native.start.mockImplementation(async () => ({
    result: new Promise<ASRTranscript>(resolve => {
      finish = resolve;
    }),
    stop: async () => undefined,
    cancel: async () => undefined,
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const render = (requestId: number, enabled = true) =>
    root.render(
      <QueryClientProvider client={client}>
        <MobileEditorBottomToolbar
          controller={controller}
          autoStartVoice={enabled}
          autoStartVoiceRequestId={requestId}
        />
      </QueryClientProvider>
    );
  try {
    await act(async () => render(1, false));
    expect(native.start).not.toHaveBeenCalled();
    await act(async () => render(1));
    await act(async () => finish({ text: "第一段" }));
    expect(Node.string(editor)).toBe("第一段");
    await act(async () => render(1));
    expect(native.start).toHaveBeenCalledTimes(1);
    await act(async () => render(2));
    await act(async () => finish({ text: "第二段" }));
    expect(Node.string(editor)).toBe("第一段第二段");
    expect(native.start).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    client.clear();
    host.remove();
    vi.resetAllMocks();
  }
});
