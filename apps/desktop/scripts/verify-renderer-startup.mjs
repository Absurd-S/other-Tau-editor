import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(root, "package.json"));

async function verifyApplication(directory) {
  await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(24678, "127.0.0.1", () => server.close(resolve));
  });
  const home = path.join(directory, "application", "home");
  const userData = path.join(directory, "application", "electron");
  const appDirectory = path.join(home, ".editor");
  await mkdir(appDirectory, { recursive: true });
  await mkdir(userData, { recursive: true });
  await writeFile(
    path.join(appDirectory, "setting.json"),
    JSON.stringify({
      language: "en-US",
      database: { active: "data.db", databases: [{ name: "data.db", version: 1 }] },
      llmProviders: [],
    })
  );
  const sql = await readFile(
    path.resolve(root, "../../packages/db-schema/schema/main.sql"),
    "utf8"
  );
  const version = JSON.parse(
    await readFile(path.resolve(root, "../../packages/db-schema/schema/main-version.json"), "utf8")
  );
  const Database = require("better-sqlite3");
  const file = path.join(appDirectory, "data.db");
  const initial = new Database(file);
  try {
    initial.exec(sql);
    const meta = initial.prepare("INSERT INTO schema_meta VALUES(?,?,1)");
    meta.run("main_schema_hash", createHash("sha256").update(sql).digest("hex"));
    meta.run("main_schema_version", String(version));
    meta.run("local_generation", randomUUID());
    initial
      .prepare("INSERT INTO library_identity VALUES(1,?,?,NULL,1)")
      .run(randomUUID(), randomUUID());
  } finally {
    initial.close();
  }
  const { _electron, expect } = require("@playwright/test");
  const env = { ...process.env, TAU_HOME_DIR: home };
  for (const key of ["ELECTRON_RUN_AS_NODE", "VITE_DEV_SERVER_URL", "TAU_REPLICA_VALIDATION"])
    delete env[key];
  let application;
  try {
    application = await _electron.launch({
      executablePath: require("electron"),
      args: [root, "--window-type=main", `--user-data-dir=${userData}`],
      cwd: root,
      env,
      timeout: 120000,
    });
    await application.firstWindow();
    let page;
    await expect
      .poll(
        async () => {
          for (const candidate of application.windows())
            if (
              (await candidate
                .evaluate(() => window.electron?.windowRole)
                .catch(() => undefined)) === "main"
            ) {
              page = candidate;
              return true;
            }
          return false;
        },
        { timeout: 120000 }
      )
      .toBe(true);
    assert.equal(await application.evaluate(({ app }) => app.getPath("userData")), userData);
    assert.equal(await application.evaluate(() => process.env.TAU_HOME_DIR), home);
    const initialized = await page.evaluate(() =>
      window.electron.invoke("module-init:init-module", "database")
    );
    assert.equal(initialized.success, true);
    await page.evaluate(async () => {
      const connection = await window.electron.invoke(
        "create-or-connect-database",
        "data.db",
        false,
        "normal"
      );
      await window.electron.invoke(
        "workspace-preferences:save",
        { onboarding: "done" },
        {
          toolDatabaseName: connection.databaseName,
          toolDatabaseConnection: connection.connectionId,
        }
      );
    });
    await page.reload();
    await page.getByRole("navigation").waitFor({ timeout: 120000 });
  } finally {
    if (application) await application.close();
  }
  const saved = new Database(file, { readonly: true, fileMustExist: true });
  try {
    assert.equal(
      saved
        .prepare("SELECT value FROM workspace_preferences WHERE key='features.onboarding'")
        .pluck()
        .get(),
      "done"
    );
  } finally {
    saved.close();
  }
  console.log("[startup] ordinary main/preload/renderer and scoped SQLite write passed");
}

const directory = await realpath(await mkdtemp(path.join(tmpdir(), "tau-renderer-startup-")));
try {
  const appRootIndex = process.argv.indexOf("--app-root");
  if (appRootIndex !== -1 && !process.argv[appRootIndex + 1])
    throw new Error("--app-root 缺少路径");
  if (appRootIndex !== -1 && process.argv.includes("--application"))
    throw new Error("--application 使用当前工作区应用，不能与 --app-root 同用");
  const env = {
    ...process.env,
    TAU_STARTUP_APP_ROOT: appRootIndex === -1 ? root : path.resolve(process.argv[appRootIndex + 1]),
    TAU_STARTUP_PROFILE: directory,
    TAU_STARTUP_FAIL_DATABASE: process.argv.includes("--fail-database") ? "1" : "",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const executable = require("electron");
  await new Promise((resolve, reject) => {
    const child = spawn(executable, [path.join(import.meta.dirname, "startup/main.cjs")], {
      env,
      stdio: "inherit",
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill(), 60_000);
    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`生产启动检查失败：${code}`));
    });
  });
  if (process.argv.includes("--application")) await verifyApplication(directory);
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
