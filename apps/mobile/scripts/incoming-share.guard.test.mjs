import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { parseJniKeepRules } from "../../../scripts/mobile-release.mjs";

const nativeRoot = new URL("../src-tauri/", import.meta.url);

test("分享接收管线实际调用的 JNI 方法均在 release R8 保留规则中", () => {
  const sources = readdirSync(new URL("src/", nativeRoot)).filter(name =>
    /^incoming_.*\.rs$/.test(name)
  );
  assert.ok(sources.length > 0, "必须扫描到接收管线源码");
  const methods = sources.flatMap(name =>
    [
      ...readFileSync(new URL(`src/${name}`, nativeRoot), "utf8").matchAll(
        /\.call_method\(\s*activity,\s*"([^\"]+)"/g
      ),
    ].map(match => match[1])
  );
  assert.ok(methods.length > 0, "必须扫描到实际 JNI 调用");
  const activity = readFileSync(
    new URL("gen/android/app/src/main/java/com/txiong/tau_mobile/MainActivity.kt", nativeRoot),
    "utf8"
  );
  const packageName = /^package\s+([\w.]+)/m.exec(activity)?.[1];
  assert.ok(packageName, "MainActivity 必须声明包名");
  const rules = parseJniKeepRules(
    readFileSync(new URL("gen/android/app/proguard-jni.pro", nativeRoot), "utf8")
  );
  const kept = rules.find(rule => rule.className === `${packageName}.MainActivity`);
  for (const method of methods) {
    assert.ok(kept?.methods.includes(method), `Rust 调用的 ${method} 缺少 release R8 保留规则`);
  }
});
