// @vitest-environment node
import Database from "better-sqlite3";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { localResourceFixture } from "./local-resource-fixture";
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ctx = vi.hoisted(() => ({
  root: "",
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  updateMeta: vi.fn(),
  getById: vi.fn(),
  updateDuration: vi.fn(),
  db: null as Database.Database | null,
}));

vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: never) => ctx.handlers.set(channel, handler) },
  systemPreferences: {},
}));
vi.mock("electron-log", () => ({ default: { warn: vi.fn() } }));
vi.mock("../../services/library-storage/host", () => ({
  libraryExecution: { paths: () => ({ location: { root: ctx.root } }) },
}));
vi.mock("../../services/library-storage/request", () => ({
  libraryRequestHandler: (handler: unknown) => handler,
}));
// 没有 ffmpeg 时保留原始录音，正好覆盖「封装失败也不丢数据」
vi.mock("../../utils/FfmpegService", () => ({
  default: { ensureBinary: vi.fn(async () => Promise.reject(new Error("no ffmpeg"))) },
}));
vi.mock("../database", () => ({
  default: {
    getDatabase: () => ctx.db,
    get databases() {
      return new Map([["library.db", ctx.db]]);
    },
    replicaResourceContext: () => ({ directory: ctx.root, home: "/home", locationId: "location" }),
    importReplicaResource: (_name: string, path: string, check: () => void) =>
      localResourceFixture(ctx.db!, ctx.root).importFile(path, check),
  },
}));
vi.mock("../tables/audio-note", () => ({
  default: {
    updateMeta: ctx.updateMeta,
    updateDuration: ctx.updateDuration,
    getById: ctx.getById,
  },
}));

const call = (channel: string, ...args: unknown[]) => ctx.handlers.get(channel)!({}, ...args);

async function freshModule() {
  vi.resetModules();
  ctx.handlers.clear();
  (await import("../audio-recording")).default.init();
}

beforeEach(async () => {
  ctx.db = new Database(":memory:");
  ctx.db.exec(schema);
  ctx.root = await mkdtemp(join(tmpdir(), "tau-recording-"));
  ctx.getById.mockReset().mockReturnValue({ metaInfo: { type: "recording", resourcePath: "" } });
  ctx.updateMeta.mockReset().mockImplementation((_db, payload) => payload);
});
afterEach(async () => {
  ctx.db?.close();
  await rm(ctx.root, { recursive: true, force: true });
});

// 录音中应用崩溃：重启后这段录音要能被找回并写回原来的音频笔记，已录内容一字节不丢
it("录音中途退出后，重启能列出未结束的录音并恢复到原音频笔记", async () => {
  await freshModule();
  const sessionId = (await call("audio-recording:start", {
    audioNoteId: 7,
    database: "library.db",
  })) as string;
  await call("audio-recording:append", sessionId, new Uint8Array([1, 2, 3]));
  await call("audio-recording:append", sessionId, new Uint8Array([4, 5]));

  await freshModule();
  const pending = (await call("audio-recording:pending")) as Array<Record<string, unknown>>;
  expect(pending).toMatchObject([{ sessionId, audioNoteId: 7, database: "library.db", bytes: 5 }]);

  await call("audio-recording:finish", sessionId);
  const meta = ctx.updateMeta.mock.calls[0]?.[1].metaInfo as { type: string; resourcePath: string };
  expect(meta.type).toBe("recording");
  const saved = await localResourceFixture(ctx.db!, ctx.root).resolve(meta.resourcePath);
  if (!saved) throw new Error("录音原件不可读");
  expect([...(await readFile(saved))]).toEqual([1, 2, 3, 4, 5]);
  expect(await readdir(join(ctx.root, "recordings"))).toEqual([]);
  expect(await call("audio-recording:pending")).toEqual([]);
});

it("录音进行中的会话不出现在待恢复列表里", async () => {
  await freshModule();
  const sessionId = await call("audio-recording:start", { audioNoteId: 1, database: "a.db" });
  await call("audio-recording:append", sessionId, new Uint8Array([1]));
  expect(await call("audio-recording:pending")).toEqual([]);
});

// 写库失败不能消耗恢复清单，否则文件虽在磁盘上，用户也再找不回这段录音。
it("收尾写库失败后仍能恢复原始音频并安全重试", async () => {
  await freshModule();
  const id = await call("audio-recording:start", { audioNoteId: 7, database: "library.db" });
  await call("audio-recording:append", id, new Uint8Array([9, 8, 7]));
  ctx.updateMeta.mockImplementationOnce(() => {
    throw new Error("database unavailable");
  });
  await expect(call("audio-recording:finish", id)).rejects.toThrow("database unavailable");
  expect(await call("audio-recording:pending")).toMatchObject([{ sessionId: id, bytes: 3 }]);
  expect([...(await readFile(join(ctx.root, "recordings", `${id}.webm.part`)))]).toEqual([9, 8, 7]);
  expect(await readdir(join(ctx.root, "resources"))).not.toContain(`${id}.webm`);
  await call("audio-recording:finish", id);
  const saved = await localResourceFixture(ctx.db!, ctx.root).resolve(
    ctx.updateMeta.mock.calls.at(-1)![1].metaInfo.resourcePath
  );
  if (!saved) throw new Error("录音重试后不可读");
  expect([...(await readFile(saved))]).toEqual([9, 8, 7]);
  expect(await call("audio-recording:pending")).toEqual([]);
});

// 来源变为托管URI后，已写库但清理未完成的重试仍必须认回原件，不能拿旧片段覆写成另一份录音。
it("托管录音已保存后重试收尾保留原件并完成旧片段清理", async () => {
  await freshModule();
  const id = await call("audio-recording:start", { audioNoteId: 7, database: "library.db" });
  await call("audio-recording:append", id, new Uint8Array([9, 9]));
  await mkdir(join(ctx.root, "resources"), { recursive: true });
  const output = join(ctx.root, "resources", `${id}.webm`);
  await writeFile(output, new Uint8Array([1, 2, 3]));
  const files = localResourceFixture(ctx.db!, ctx.root);
  const reference = await files.importFile(output);
  ctx.getById.mockReturnValue({ metaInfo: { type: "recording", resourcePath: reference } });
  const note = (await call("audio-recording:finish", id)) as { metaInfo: { resourcePath: string } };
  expect(note.metaInfo.resourcePath).toBe(reference);
  const saved = await files.resolve(reference);
  if (!saved) throw new Error("恢复时丢失已登记的录音");
  expect([...(await readFile(saved))]).toEqual([1, 2, 3]);
  expect(await call("audio-recording:pending")).toEqual([]);
  expect(await readdir(join(ctx.root, "recordings"))).toEqual([]);
  expect(await readdir(join(ctx.root, "resources"))).not.toContain(`${id}.webm`);
});
