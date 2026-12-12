import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  acquireIOSBuildLock,
  appleRoot,
  mobileRoot,
  preflightIOSSigning,
  prepareIOSProject,
  readIOSContext,
  verifyIOSApp,
} from "./ios-build-support.mjs";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log(
    "用法：pnpm --filter mobile build:ios:release\n自动接入分享扩展与小组件、检查签名并构建正式 IPA。仅准备工程与检查签名：pnpm --filter mobile prepare:ios"
  );
  process.exit(0);
}
if (args.length && (args.length !== 1 || args[0] !== "--prepare")) {
  console.error("参数无效，请运行 pnpm --filter mobile build:ios:release --help。");
  process.exit(1);
}

let child;
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    interrupted = true;
    if (child) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  });
}

async function run(command, parameters) {
  if (interrupted) throw new Error("构建已中断");
  console.log(`\n运行：${command} ${parameters.join(" ")}`);
  try {
    await new Promise((resolve, reject) => {
      child = spawn(command, parameters, { cwd: mobileRoot, detached: true, stdio: "inherit" });
      child.on("error", reject);
      child.on("close", (code, signal) =>
        code === 0 && !interrupted
          ? resolve()
          : reject(new Error(`${command} 失败（${signal ?? code}）`))
      );
    });
  } finally {
    child = undefined;
  }
}

async function main() {
  const context = readIOSContext();
  const lock = acquireIOSBuildLock();
  let temporary;
  try {
    prepareIOSProject(context);
    const profiles = preflightIOSSigning(context, "distribution");
    prepareIOSProject(context, "distribution", profiles);
    console.log("已接入分享扩展与小组件，主应用和两个扩展的分发签名预检通过。");
    if (args[0] === "--prepare") return;
    await run("pnpm", ["run", "check:rust"]);
    await run("pnpm", ["run", "db:schema:prepare"]);
    await run("pnpm", ["-w", "docs:skill:build"]);
    await run("pnpm", ["run", "sync:ios:icons"]);
    await run("pnpm", [
      "exec",
      "tauri",
      "ios",
      "build",
      "--target",
      "aarch64",
      "--export-method",
      "app-store-connect",
      "--ci",
    ]);
    const archiveApp = path.join(
      appleRoot,
      "build",
      `${context.config.productName}_iOS.xcarchive`,
      "Products/Applications",
      `${context.config.productName}.app`
    );
    verifyIOSApp(context, archiveApp, "distribution");
    const ipa = path.join(appleRoot, "build/arm64", `${context.config.productName}.ipa`);
    if (!fs.existsSync(ipa)) throw new Error(`未找到本次 IPA：${ipa}`);
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tau-ios-export-"));
    await run("ditto", ["-x", "-k", ipa, temporary]);
    const applications = verifyIOSApp(
      context,
      path.join(temporary, "Payload", `${context.config.productName}.app`),
      "distribution"
    );
    fs.writeFileSync(
      path.join(appleRoot, "build/ios-verification.json"),
      `${JSON.stringify({ ipa, applications }, null, 2)}\n`
    );
    console.log(`\n构建完成，主应用、分享扩展和小组件均已通过产物校验：\n${ipa}`);
  } finally {
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
    lock.release();
  }
}

main().catch(error => {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
});
