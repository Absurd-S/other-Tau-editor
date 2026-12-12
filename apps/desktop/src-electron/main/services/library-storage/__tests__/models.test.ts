// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryRegistry } from "../registry";
import { LibraryExecutionContext } from "../context";
import { RuntimeAssets } from "../../runtime-assets";
import { SharedModelStorage } from "../../shared-model-storage";
import { ModelStorage } from "../../model-storage";
import type { LibraryLocation } from "@/commands/contracts/library-storage";

vi.mock("electron", () => ({ app: { getPath: () => "unused" } }));
let root: string;
let registry: LibraryRegistry;
let execution: LibraryExecutionContext;
let models: SharedModelStorage;
let a: LibraryLocation;
let b: LibraryLocation;

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tau-library-models-")));
  registry = new LibraryRegistry({
    profileDirectory: () => path.join(root, "profile"),
    appDirectory: () => path.join(root, "legacy"),
  });
  execution = new LibraryExecutionContext(registry);
  models = new SharedModelStorage({
    registry,
    catalog: () => [{ name: "weights", files: ["model.bin"] }],
    create: persistence =>
      new ModelStorage(
        () => path.join(root, "profile"),
        () => [{ name: "weights", files: ["model.bin"] }],
        persistence
      ),
  });
  const create = async (name: string) => {
    const directory = path.join(root, name);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, name + ".db"), "isolated-library");
    await fs.writeFile(
      path.join(directory, "library.json"),
      JSON.stringify({ format: "tau-library", version: 1, id: randomUUID(), name: name + ".db" })
    );
    return registry.registerDirectory(directory);
  };
  a = await create("A");
  b = await create("B");
  await registry.initializeModels(a.name);
});
afterEach(async () => {
  expect(path.dirname(path.resolve(root))).toBe(await fs.realpath(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^tau-library-models-/);
  await fs.rm(root, { recursive: true, force: true });
});
const runA = <T>(task: () => T) => execution.run(a.name, a.locationId, task);
const runB = <T>(task: () => T) => execution.run(b.name, b.locationId, task);

describe("模型文件的库目录与物理路径租约", () => {
  it("目标位于别库内或包含别库时，运行包与探测文件写入前即拒绝", async () => {
    const source = runA(() => models.directory("transcription"));
    await fs.mkdir(path.join(source, "runtime-packages", "faster-whisper-cpu"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(source, "runtime-packages", "faster-whisper-cpu", "faster-whisper.exe"),
      "existing program"
    );
    const target = path.join(b.root, "custom-models");
    await fs.mkdir(target);
    for (const [directory, code] of [
      [target, "conflict"],
      [root, "invalid-path"],
    ]) {
      await expect(
        runA(() =>
          models.change({
            id: randomUUID(),
            kind: "transcription",
            directory: source,
            target: directory,
            mode: "move",
          })
        )
      ).rejects.toMatchObject({ code });
    }
    expect(await fs.readdir(target)).toEqual([]);
    expect(await fs.stat(path.join(root, "runtime-packages")).catch(() => null)).toBeNull();
  });

  it("两类模型目录允许精确共用，拒绝嵌套且不会在拒绝的目录写安装文件", async () => {
    const external = path.join(root, "external");
    await fs.mkdir(path.join(external, "nested"), { recursive: true });
    await registry.changeModelDirectory("embedding", models.directory("embedding"), external);
    await expect(
      runA(() =>
        models.change({
          id: "nested",
          kind: "transcription",
          directory: models.directory("transcription"),
          target: path.join(external, "nested"),
          mode: "use",
        })
      )
    ).rejects.toMatchObject({ code: "invalid-path" });
    expect(await fs.readdir(path.join(external, "nested"))).toEqual([]);
    await registry.changeModelDirectory(
      "transcription",
      models.directory("transcription"),
      external
    );
    expect(runA(() => models.directory("transcription"))).toBe(external);
  });

  it("登记失败保留已校验运行包与原权重，重试复用运行包且进度不倒退", async () => {
    const source = runA(() => models.directory("transcription"));
    await fs.mkdir(path.join(source, "weights"), { recursive: true });
    await fs.writeFile(path.join(source, "weights/model.bin"), "model weights");
    const staging = path.join(root, "runtime-download");
    await fs.mkdir(staging);
    await fs.writeFile(path.join(staging, "faster-whisper.exe"), "runtime bytes");
    await runA(() => models.installRuntime("faster-whisper-cpu", staging));
    const target = path.join(root, "moved-models");
    await fs.mkdir(target);
    const input = {
      id: "retry-runtime",
      kind: "transcription" as const,
      directory: source,
      target,
      mode: "move" as const,
    };
    const rename = fs.rename.bind(fs);
    const fault = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("library-locations.json"))
        throw Object.assign(new Error("registry full"), { code: "ENOSPC" });
      return rename(from, to);
    });
    const progress: number[] = [];
    models.setHooks({ progress: value => progress.push(value.copiedBytes) });
    await expect(runA(() => models.change(input))).rejects.toMatchObject({ code: "ENOSPC" });
    expect(progress.every((bytes, index) => index === 0 || bytes >= progress[index - 1])).toBe(
      true
    );
    expect(runA(() => models.directory("transcription"))).toBe(source);
    expect(await fs.readFile(path.join(source, "weights/model.bin"), "utf8")).toBe("model weights");
    const copied = path.join(target, "runtime-packages/faster-whisper-cpu/faster-whisper.exe");
    expect(await fs.readFile(copied, "utf8")).toBe("runtime bytes");
    const identity = (await fs.stat(copied)).ino;
    fault.mockRestore();
    await runA(() => models.change(input));
    expect((await fs.stat(copied)).ino).toBe(identity);
    expect(runA(() => models.runtimeFile("faster-whisper-cpu", "faster-whisper.exe"))).toBe(copied);
    expect(await fs.readFile(path.join(target, "weights/model.bin"), "utf8")).toBe("model weights");
  });

  it("下载期间切库，另一库仍从同一目录读取模型", async () => {
    const entered = gate(),
      release = gate();
    const task = runA(() =>
      models.use("transcription", async directory => {
        entered.resolve();
        await release.promise;
        expect(models.directory("transcription")).toBe(directory);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, "model.bin"), "A模型");
        return directory;
      })
    );
    await entered.promise;
    const shared = runB(() => models.directory("transcription"));
    expect(shared).toBe(path.join(root, "models", "transcription"));
    release.resolve();
    expect(await task).toBe(shared);
    expect(await fs.readFile(path.join(shared, "model.bin"), "utf8")).toBe("A模型");
    expect(await fs.stat(path.join(b.root, "models")).catch(() => null)).toBeNull();
  });
  it("两库自选同一个外部目录时，一库使用模型会阻止另一库移动或删除", async () => {
    const shared = path.join(root, "shared"),
      target = path.join(root, "target");
    await Promise.all([fs.mkdir(shared), fs.mkdir(target)]);
    await registry.changeModelDirectory("transcription", models.directory("transcription"), shared);
    const entered = gate(),
      release = gate();
    const task = runA(() =>
      models.use("transcription", async () => {
        entered.resolve();
        await release.promise;
      })
    );
    await entered.promise;
    await expect(
      runB(() =>
        models.change({
          id: "shared-move",
          kind: "transcription",
          directory: shared,
          target,
          mode: "move",
        })
      )
    ).rejects.toMatchObject({ code: "busy" });
    await expect(
      runB(() => models.exclusive("transcription", async () => undefined))
    ).rejects.toMatchObject({ code: "busy" });
    release.resolve();
    await task;
    await runB(() =>
      models.change({
        id: "shared-use",
        kind: "transcription",
        directory: shared,
        target,
        mode: "use",
      })
    );
    expect(runA(() => models.directory("transcription"))).toBe(target);
    expect(runB(() => models.directory("transcription"))).toBe(target);
  });
  it("升级合并相同模型，只清理已核验的权重，迁库与重开都保留公共位置", async () => {
    for (const item of [a, b]) {
      const source = path.join(item.root, "models");
      await fs.mkdir(path.join(source, "weights"), { recursive: true });
      await fs.writeFile(path.join(source, "weights/model.bin"), "same weights");
      await fs.writeFile(path.join(source, "unknown.txt"), "keep");
    }
    await models.importPending();
    const shared = models.directory("transcription");
    expect(await fs.readFile(path.join(shared, "weights/model.bin"), "utf8")).toBe("same weights");
    for (const item of [a, b]) {
      expect(await fs.readdir(path.join(item.root, "models"))).toEqual(["unknown.txt"]);
    }
    const target = path.join(root, "new-parent", "A");
    await fs.cp(a.root, target, { recursive: true });
    await registry.commitMove(a.name, a.locationId, target, "move");
    const reopened = new LibraryRegistry({
      profileDirectory: () => path.join(root, "profile"),
      appDirectory: () => path.join(root, "legacy"),
    });
    expect((await reopened.initializeModels(b.name)).transcription).toBe(shared);
  });

  it("归并已安装程序后各库使用公共运行包，原目录只清理已核验的安装", async () => {
    const staged = path.join(root, "download");
    await fs.mkdir(staged);
    await fs.writeFile(path.join(staged, "faster-whisper.exe"), "program");
    const source = registry.defaultModelDirectory(a, "transcription");
    const old = await new RuntimeAssets(registry).installPrepared(
      a,
      source,
      "faster-whisper-cpu",
      staged
    );
    await models.initialize(a.name);
    await models.snapshot("transcription");
    const program = runB(() => models.runtimeFile("faster-whisper-cpu", "faster-whisper.exe"));
    expect(program).toBe(
      path.join(root, "models/runtime-packages/faster-whisper-cpu/faster-whisper.exe")
    );
    expect(await fs.readFile(program, "utf8")).toBe("program");
    await expect(fs.stat(old)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("同名内容不同的模型保留原件，明确选用公共版本后才结束归并", async () => {
    for (const item of [a, b]) {
      await fs.mkdir(path.join(item.root, "models/weights"), { recursive: true });
      await fs.writeFile(path.join(item.root, "models/weights/model.bin"), item.name);
    }
    await models.importPending();
    const source = path.join(b.root, "models");
    expect((await models.snapshot("transcription")).importIssue).toMatchObject({
      source,
      conflict: true,
    });
    await models.importPending({ kind: "transcription", source });
    expect((await models.snapshot("transcription")).importIssue).toBeUndefined();
    expect(await fs.readFile(path.join(source, "weights/model.bin"), "utf8")).toBe(b.name);
    expect(
      await fs.readFile(path.join(models.directory("transcription"), "weights/model.bin"), "utf8")
    ).toBe(a.name);
  });

  it.each([false, true])(
    "另一类模型仍引用共享目录时也保留原文件，库移出清单=%s",
    async detached => {
      const shared = path.join(root, "shared-kinds"),
        target = path.join(root, "target-kinds");
      await fs.mkdir(path.join(shared, "weights"), { recursive: true });
      await fs.mkdir(target);
      await fs.writeFile(path.join(shared, "weights", "model.bin"), "同一路径被两种模型引用");
      await registry.changeModelDirectory(
        "transcription",
        models.directory("transcription"),
        shared
      );
      await registry.changeModelDirectory("embedding", models.directory("embedding"), shared);
      if (detached) await registry.detach(b.name, b.locationId);
      await runA(() =>
        models.change({
          id: "move-cross-kind",
          kind: "transcription",
          directory: shared,
          target,
          mode: "move",
        })
      );
      expect(await fs.readFile(path.join(shared, "weights", "model.bin"), "utf8")).toBe(
        "同一路径被两种模型引用"
      );
      expect(await fs.readFile(path.join(target, "weights", "model.bin"), "utf8")).toBe(
        "同一路径被两种模型引用"
      );
    }
  );
  it("公共模型盘离线时不在原挂载点新建目录，也不回退到另一库", async () => {
    const target = path.join(root, "disk", "external");
    await fs.mkdir(target, { recursive: true });
    await models.change({
      id: "change",
      kind: "embedding",
      directory: models.directory("embedding"),
      target,
      mode: "use",
    });
    await fs.rename(path.dirname(target), path.join(root, "offline"));
    await expect(
      runB(() => models.use("embedding", async dir => fs.mkdir(dir, { recursive: true })))
    ).rejects.toMatchObject({ code: "unavailable" });
    expect((await models.snapshot("embedding")).available).toBe(false);
    expect(await fs.stat(target).catch(() => null)).toBeNull();
  });
});
