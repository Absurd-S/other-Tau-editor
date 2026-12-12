// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryDirectoryMarker } from "@/commands/contracts/library-storage";
import { LibraryRegistry } from "../registry";
import { normalizeLibraryName } from "../files";
import { localSessionId } from "../../../modules/collaboration/session-identity";

import nameCases from "../../../../../../../packages/db-schema/fixtures/library-names.json";

it("按跨端名称样例定位同一个云端目录", () => {
  for (const { input, name, hash } of nameCases) {
    if (name === null) expect(() => normalizeLibraryName(input)).toThrow();
    else expect(createHash("sha256").update(normalizeLibraryName(input)).digest("hex")).toBe(hash);
  }
});

let root: string;
let profile: string;
let app: string;
let registry: LibraryRegistry;

const openRegistry = () =>
  new LibraryRegistry({ profileDirectory: () => profile, appDirectory: () => app });

async function fixture(directory: string, name = "工作.db", id = randomUUID()) {
  const marker: LibraryDirectoryMarker = { format: "tau-library", version: 1, id, name };
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "library.json"), JSON.stringify(marker));
  await fs.writeFile(path.join(directory, name), "数据库原始字节");
  return marker;
}

beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "tau-library-registry-中文 空格-"))
  );
  profile = path.join(root, "profile");
  app = path.join(root, "旧应用目录");
  registry = openRegistry();
});

afterEach(async () => {
  vi.restoreAllMocks();
  // 所有测试写入均由本用例的 mkdtemp 根拥有。
  expect(path.dirname(root)).toBe(await fs.realpath(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^tau-library-registry-/);
  await fs.rm(root, { recursive: true, force: true });
});

describe("本机库位置登记的持久提交与隔离", () => {
  it("多次迁库并重新加载登记后，本机会话与历史仍使用原身份", async () => {
    const first = path.join(root, "first");
    await fixture(first);
    let current = await registry.registerDirectory(first);
    const original = localSessionId(registry.sessionDatabasePath(current.name), 42, 123);
    for (const destination of ["second", "third"]) {
      const target = path.join(root, destination);
      await fs.cp(current.root, target, { recursive: true });
      current = await registry.commitMove(current.name, current.locationId, target, randomUUID());
      registry = openRegistry();
      expect(localSessionId(registry.sessionDatabasePath(current.name), 42, 123)).toBe(original);
      expect(registry.databasePath(current.name)).toBe(path.join(target, current.name));
    }
  });
  it("没有登记时只报告未建库，不在默认目录创建数据库", async () => {
    expect(registry.snapshot().libraries).toEqual([]);
    expect(() => registry.databasePath("data.db")).toThrow("请先创建或打开数据库");
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("登记损坏时保留原始字节并拒绝启动，不按空登记创建默认库", async () => {
    await fs.mkdir(profile);
    const filename = path.join(profile, "library-locations.json");
    const broken = '{"version":1,"libraries":[';
    await fs.writeFile(filename, broken);
    expect(() => registry.snapshot()).toThrow("登记损坏");
    expect(await fs.readFile(filename, "utf8")).toBe(broken);
    expect(await fs.readdir(root)).toEqual(["profile"]);
  });

  it("多个库并发登记后都能从各自目录重开，返回值不能改写登记", async () => {
    const first = path.join(root, "磁盘A", "工作");
    const second = path.join(root, "磁盘B", "私人");
    await Promise.all([fixture(first), fixture(second, "私人.db")]);
    const [a, b] = await Promise.all([
      registry.registerDirectory(first),
      registry.registerDirectory(second),
    ]);
    a.root = "被调用方修改";
    const reopened = openRegistry();
    expect(reopened.databasePath("工作")).toBe(path.join(first, "工作.db"));
    expect(reopened.databasePath(b.name)).toBe(path.join(second, "私人.db"));
  });

  it("登记写入失败时旧快照仍有效，重试同一候选可成功且不丢文件", async () => {
    const directory = path.join(root, "候选");
    await fixture(directory);
    const rename = fs.rename.bind(fs);
    const failing = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("library-locations.json"))
        throw Object.assign(new Error("磁盘已满"), { code: "ENOSPC" });
      return rename(from, to);
    });
    await expect(registry.registerDirectory(directory)).rejects.toMatchObject({ code: "ENOSPC" });
    expect(registry.snapshot().libraries).toEqual([]);
    expect(openRegistry().snapshot().libraries).toEqual([]);
    expect(await fs.readFile(path.join(directory, "工作.db"), "utf8")).toBe("数据库原始字节");
    failing.mockRestore();
    const saved = await registry.registerDirectory(directory);
    expect(openRegistry().location(saved.name).id).toBe(saved.id);
  });

  it("旧库登记只接纳存在的文件，默认 libraries 下的新库不会与共享旧根冲突", async () => {
    await fs.mkdir(app);
    await fs.writeFile(path.join(app, "data.db"), "旧库内容");
    await registry.registerLegacy(["data"]);
    const directory = path.join(app, "libraries", "新库");
    await fixture(directory, "新库.db");
    await registry.registerDirectory(directory);
    expect(openRegistry().databasePath("data")).toBe(path.join(app, "data.db"));
    expect(openRegistry().databasePath("新库")).toBe(path.join(directory, "新库.db"));
    await expect(registry.registerLegacy(["不存在"])).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(
      openRegistry()
        .snapshot()
        .libraries.map(item => item.name)
    ).toEqual(["data.db", "新库.db"]);
  });

  it("同名库位于不同目录时不能覆盖已登记的位置", async () => {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    await Promise.all([fixture(first, "Work.db"), fixture(second, "work.db")]);
    await registry.registerDirectory(first);
    await expect(registry.registerDirectory(second)).rejects.toMatchObject({ code: "conflict" });
    expect(openRegistry().databasePath("Work")).toBe(path.join(first, "Work.db"));
  });

  it("显式保留缺失旧库只登记位置，已有目录仍不能当作数据库", async () => {
    await registry.registerLegacy(["缺失"], { allowMissing: true });
    expect(openRegistry().databasePath("缺失")).toBe(path.join(app, "缺失.db"));
    await expect(fs.stat(app)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.mkdir(path.join(app, "目录.db"), { recursive: true });
    await expect(registry.registerLegacy(["目录"], { allowMissing: true })).rejects.toMatchObject({
      code: "invalid-path",
    });
    expect(
      openRegistry()
        .snapshot()
        .libraries.map(item => item.name)
    ).toEqual(["缺失.db"]);
  });

  it("候选位置不能与另一库或固定 profile 重叠", async () => {
    const first = path.join(root, "owned");
    const nested = path.join(first, "nested");
    await fixture(first);
    await fixture(nested, "子库.db");
    await registry.registerDirectory(first);
    await expect(registry.registerDirectory(nested)).rejects.toMatchObject({ code: "conflict" });
    const inProfile = path.join(profile, "误选");
    await fixture(inProfile, "配置库.db");
    await expect(registry.registerDirectory(inProfile)).rejects.toMatchObject({
      code: "invalid-path",
    });
  });

  it("迁移提交后旧任务代次失效，库身份保留且重复提交幂等", async () => {
    const first = path.join(root, "source");
    const target = path.join(root, "target");
    await fixture(first);
    const before = await registry.registerDirectory(first);
    await fs.cp(first, target, { recursive: true });
    const moved = await registry.commitMove(before.name, before.locationId, target, "move-1");
    expect(moved.id).toBe(before.id);
    expect(moved.locationId).not.toBe(before.locationId);
    expect(() => registry.location(before.name, before.locationId)).toThrow("位置已更改");
    expect(openRegistry().databasePath(before.name)).toBe(path.join(target, before.name));
    expect(await registry.commitMove(before.name, before.locationId, target, "move-1")).toEqual(
      moved
    );
    expect(moved.historicalRoots).toContain(first);
    expect(await fs.readFile(path.join(first, before.name), "utf8")).toBe("数据库原始字节");
  });

  it("提交其他库的候选失败后原位置仍可用，随后可提交正确候选", async () => {
    const source = path.join(root, "source");
    const wrong = path.join(root, "wrong");
    const target = path.join(root, "target");
    await Promise.all([fixture(source), fixture(wrong)]);
    const before = await registry.registerDirectory(source);
    await expect(
      registry.commitMove(before.name, before.locationId, wrong, "move-wrong")
    ).rejects.toMatchObject({ code: "identity-mismatch" });
    expect(registry.location(before.name)).toEqual(before);
    await fs.cp(source, target, { recursive: true });
    await registry.commitMove(before.name, before.locationId, target, "move-right");
    expect(openRegistry().databasePath(before.name)).toBe(path.join(target, before.name));
  });

  it("根目录暂时不可用时保留登记，不创建空文件或回退旧路径", async () => {
    const source = path.join(root, "source");
    const offline = path.join(root, "offline");
    await fixture(source);
    const entry = await registry.registerDirectory(source);
    await fs.rename(source, offline);
    await expect(registry.inspectDirectory(entry.root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(openRegistry().location(entry.name)).toEqual(entry);
    expect(await fs.readdir(root)).not.toContain("source");
    await fs.rename(offline, source);
    expect((await registry.inspectDirectory(entry.root)).marker.id).toBe(entry.id);
  });

  it("目录联接不能作为候选库接管，外部文件始终不动", async () => {
    const real = path.join(root, "real");
    const linked = path.join(root, "linked");
    await fixture(real);
    await fs.symlink(real, linked, process.platform === "win32" ? "junction" : "dir");
    await expect(registry.registerDirectory(linked)).rejects.toMatchObject({
      code: "invalid-path",
    });
    expect(await fs.readFile(path.join(real, "工作.db"), "utf8")).toBe("数据库原始字节");
  });

  it("本机只有一个库外自选目录时沿用原位置，另一个类型默认使用活动库的上级目录", async () => {
    const external = path.join(root, "external");
    await fs.mkdir(external);
    await fs.mkdir(app);
    await fs.writeFile(path.join(app, "旧库.db"), "original");
    await registry.registerLegacy([{ name: "旧库.db", modelDirectories: { embedding: external } }]);
    const directory = path.join(root, "notes", "work");
    await fixture(directory);
    const current = await registry.registerDirectory(directory);
    const shared = await registry.initializeModels(current.name);
    expect(shared.embedding).toBe(external);
    expect(shared.transcription).toBe(path.join(root, "notes", "models", "transcription"));
    await expect(registry.validateTarget(path.join(external, "other"))).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      registry.validateModelTarget("embedding", path.join(directory, "model"))
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("两类模型位置并发更改都能保留，同类过期请求不能覆盖已提交的选择", async () => {
    const directory = path.join(root, "notes");
    await fixture(directory);
    const current = await registry.registerDirectory(directory);
    const previous = await registry.initializeModels(current.name);
    const speech = path.join(root, "speech"),
      vectors = path.join(root, "vectors");
    await Promise.all([fs.mkdir(speech), fs.mkdir(vectors)]);
    await Promise.all([
      registry.changeModelDirectory("transcription", previous.transcription, speech),
      registry.changeModelDirectory("embedding", previous.embedding, vectors),
    ]);
    await expect(
      registry.changeModelDirectory("transcription", previous.transcription, vectors)
    ).rejects.toMatchObject({ code: "source-changed" });
    expect(openRegistry().sharedModels()).toMatchObject({
      transcription: speech,
      embedding: vectors,
    });
    await expect(
      registry.validateModelTarget("transcription", path.join(vectors, "nested"))
    ).rejects.toMatchObject({ code: "invalid-path" });
  });
});

describe("数据库名称的文件系统边界", () => {
  it.each(["../notes", "folder/name", "CON", "nul.db", "notes.", "", "x:y", "a\0b"])(
    "拒绝不能成为独立主库文件名的输入 %j",
    value => expect(() => normalizeLibraryName(value)).toThrow()
  );

  it("后缀与 Unicode 表示等价的名称归一化，但保留用户库名", () => {
    expect(normalizeLibraryName("  工作资料.DB ")).toBe("工作资料.db");
    expect(normalizeLibraryName("Cafe\u0301")).toBe(normalizeLibraryName("Café.db"));
  });
});
