// @vitest-environment node
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { WebContents } from "electron";
import Database from "better-sqlite3";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localResourceFixture } from "../../../modules/__tests__/local-resource-fixture";
import { startResource, finishResource } from "../import-resource";

const context = { databaseName: "local.db", connectionId: "original", locationId: "initial" };
let db: Database.Database;
let root: string;
let owner: WebContents;
const windowSender = () =>
  Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;

vi.mock("../request", () => ({ fileContextForEvent: () => ({ ...context }) }));
vi.mock("../../../modules/database", () => ({
  default: {
    importReplicaResource: (name: string, file: string, check: () => void) => {
      if (name !== context.databaseName) throw new Error("错误的目标库");
      return localResourceFixture(db, root).importFile(file, check);
    },
  },
}));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "local-import-"));
  owner = windowSender();
  context.connectionId = "original";
  db = new Database(":memory:");
  db.exec(schema);
});
afterEach(async () => {
  owner.emit("destroyed");
  db.close();
  await rm(root, { recursive: true, force: true });
});

it("未开同步时按内容复用原件，其他窗口和重复请求不能接管暂存文件", async () => {
  const save = async (bytes: Buffer) => {
    const stage = await startResource(owner, context);
    await writeFile(stage, bytes);
    await expect(finishResource(windowSender(), stage, bytes.length)).rejects.toThrow();
    const ref = await finishResource(owner, stage, bytes.length);
    await expect(finishResource(owner, stage, bytes.length)).rejects.toThrow();
    await expect(stat(dirname(stage))).rejects.toMatchObject({ code: "ENOENT" });
    return ref;
  };
  const bytes = Buffer.from("<html>原始内容</html>");
  const ref = await save(bytes);
  expect(ref).toMatch(/^tau-resource:[a-f0-9]{64}$/);
  expect(await save(bytes)).toEqual(ref);
  expect(await save(Buffer.from("新版本"))).not.toEqual(ref);
  const path = await localResourceFixture(db, root).resolve(ref);
  if (!path) throw new Error("旧版本丢失");
  expect(await readFile(path)).toEqual(bytes);
});

it("分块不完整、窗口跳转或同名库重连时丢弃暂存，不登记半份原件", async () => {
  for (const reason of ["partial", "navigate", "reconnect"]) {
    const stage = await startResource(owner, context);
    await writeFile(stage, "x");
    if (reason === "navigate") owner.emit("did-navigate");
    if (reason === "reconnect") context.connectionId = "reopened";
    await expect(finishResource(owner, stage, reason === "partial" ? 2 : 1)).rejects.toThrow();
    await vi.waitFor(async () =>
      expect(stat(dirname(stage))).rejects.toMatchObject({ code: "ENOENT" })
    );
  }
  expect(db.prepare("SELECT id FROM resource_blobs").all()).toEqual([]);
});
