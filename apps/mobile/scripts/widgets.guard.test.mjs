import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const native = "apps/mobile/src-tauri/gen/android/app";
const source = `${native}/src/main`;
const read = name => readFileSync(path.join(root, name), "utf8");

test("小组件原生实现与资源均进入 Git，干净检出可还原", () => {
  const directories = [
    "java/com/txiong/tau_mobile",
    "res/xml",
    "res/layout",
    "res/values",
    "res/values-night",
    "res/drawable",
  ];
  const files = directories.flatMap(directory =>
    readdirSync(path.join(root, source, directory))
      .filter(name =>
        /^(Tau.*\.kt|tau_(shortcuts|widget_.*)\.xml|widget_(tau|info)_.*\.xml|(ic|bg)_tau_.*\.xml)$/.test(
          name
        )
      )
      .map(name => `${source}/${directory}/${name}`)
  );
  assert.ok(files.length > 0, "原生小组件扫描结果不能为空");
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z", "--", source], { cwd: root, encoding: "utf8" }).split(
      "\0"
    )
  );
  for (const file of files) assert.ok(tracked.has(file), `${file} 尚未进入 Git`);
  const classes = files
    .filter(name => name.endsWith(".kt"))
    .map(read)
    .join("\n");
  const declared = [
    ...read(`${source}/AndroidManifest.xml`).matchAll(/android:name="\.(Tau\w+)"/g),
  ];
  assert.ok(declared.length > 0, "Manifest 必须声明小组件入口");
  for (const [, name] of declared)
    assert.match(classes, new RegExp(`class ${name}\\b`), `${name} 缺少实现`);
});

test("Rust 经 JNI 调用的小组件方法都有 Release 保留规则", () => {
  const rust = read("apps/mobile/src-tauri/src/widget_bridge.rs");
  const methods = [...rust.matchAll(/\.call_method\(\s*activity,\s*"(\w+)"/g)].map(
    match => match[1]
  );
  assert.ok(methods.length > 0, "JNI 入口扫描结果不能为空");
  const rules = read(`${native}/proguard-jni.pro`);
  const activity = read(`${source}/java/com/txiong/tau_mobile/MainActivity.kt`);
  for (const method of methods) {
    assert.match(rules, new RegExp(`\\b${method}\\(`), `${method} 缺少 R8 保留规则`);
    assert.match(activity, new RegExp(`fun ${method}\\(`), `${method} 缺少 Kotlin 实现`);
  }
});
