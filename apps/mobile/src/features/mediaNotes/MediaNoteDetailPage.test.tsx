import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, it, expect, vi } from "vitest";
import { setActiveDatabase, replaceLocalLibrary } from "../../services/database-runtime";
import { getMediaNoteDetail } from "../../services/mediaNotes";
import { MediaNoteDetailPage } from "./MediaNoteDetailPage";

const ipc = vi.hoisted(() =>
  vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
);
vi.mock("@tauri-apps/api/core", async importOriginal => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: ipc,
}));
vi.mock("./components/MediaNoteEditor", () => ({ MediaNoteEditor: () => null }));
vi.mock("./components/MediaMetaSheet", () => ({
  MediaMetaSheet: () => null,
  MediaDetailMetaPill: () => null,
}));
vi.mock("../../components/MobileConfirmDialog", () => ({ default: () => null }));

afterEach(() => {
  setActiveDatabase("");
  ipc.mockReset();
});

it("空闲挂载和详情刷新不写进度，暂停只提交实际播放的位置", async () => {
  setActiveDatabase("library");
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const writes: unknown[] = [];
  const reads: unknown[] = [];
  ipc.mockImplementation(async (cmd, args) => {
    if (cmd === "database_generation") return "generation";
    if (cmd === "media_note_get") {
      reads.push(JSON.parse(JSON.stringify(args?.context)));
      return {
        revision: { sourceHash: "x" },
        entry: {
          id: 1,
          kind: "audio",
          key: "audio:1",
          createTime: 1,
          title: "episode",
          sourceKind: "remote",
          sourcePath: "https://example.org/a.mp3",
          lastPositionMs: 0,
          durationMs: 60000,
          tags: [],
        },
        noteItems: [{ id: 2, contentId: 3 }],
      };
    }
    if (cmd === "prepare_content_entity_reference")
      return { sourceId: "library", kind: "audio-note", entityId: "episode" };
    if (cmd === "media_note_record_progress") {
      writes.push(args?.payload);
      return { watchStatus: "watching", lastPositionMs: 12345, autoCompleted: false };
    }
  });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MediaNoteDetailPage kind="audio" id={1} onBack={() => {}} onOpenProject={() => {}} />
        </QueryClientProvider>
      )
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector("audio")).not.toBeNull();
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(reads[0]).toEqual({ database: "library", generation: "generation" });
    expect(writes).toEqual([]);
    const player = container.querySelector("audio")!;
    Object.defineProperty(player, "paused", { value: false });
    player.currentTime = 12.345;
    await act(async () => {
      player.dispatchEvent(new Event("timeupdate"));
      player.dispatchEvent(new Event("pause"));
    });
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.useRealTimers();
  }
  expect(writes).toEqual([expect.objectContaining({ positionMs: 12345, autoComplete: true })]);
});

it("切库等待在途 IPC 并拒绝原库的迟到详情", async () => {
  setActiveDatabase("old");
  let resolve!: () => void;
  const ready = new Promise<void>(done => {
    resolve = done;
  });
  let started!: () => void;
  const entered = new Promise<void>(done => {
    started = done;
  });
  ipc.mockImplementation(async cmd => {
    if (cmd === "database_generation") return "generation";
    started();
    await ready;
    return {};
  });
  const reading = getMediaNoteDetail({ kind: "video", id: 1 });
  await entered;
  let replaced = false;
  const replacement = replaceLocalLibrary("old", async () => {
    replaced = true;
    setActiveDatabase("new");
  });
  expect(replaced).toBe(false);
  const stale = expect(reading).rejects.toThrow("DATABASE_REPLACED");
  resolve();
  await Promise.all([stale, replacement]);
  expect(replaced).toBe(true);
});
