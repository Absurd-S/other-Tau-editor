import { expect, it } from "vitest";
import { normalizeSetting } from "../useSyncSettings";
import type { SettingCompat } from "../../types";

it("缺失或无效的 TTS 字段使用空安全默认值，不生成账号", () => {
  const normalized = normalizeSetting({
    integration: { minimax: { apiKey: "" } },
    ttsProviders: null,
    ttsUsageSettings: { default: { providerId: "missing" } },
  } as unknown as SettingCompat);
  expect(normalized.ttsProviders).toEqual([]);
  expect(normalized.ttsUsageSettings).toEqual({ default: null });
});

it("标准化保留已有 TTS 账号、模型与选择", () => {
  const provider = {
    id: "a",
    name: "账号",
    pluginId: "tau.tts-minimax",
    config: { apiKey: "key" },
    models: [{ id: "m1", label: "模型" }],
  };
  const selection = { providerId: "a", modelId: "m1", voiceId: "voice" };
  const normalized = normalizeSetting({
    ttsProviders: [provider],
    ttsUsageSettings: { default: selection },
  } as unknown as SettingCompat);
  expect(normalized.ttsProviders).toEqual([provider]);
  expect(normalized.ttsUsageSettings).toEqual({ default: selection });
});

it("旧协作昵称迁为本机名称，重新读取保留改名和其他协作设置", () => {
  const legacy = { collaboration: { nickname: "随身手机", customMetadata: "保留" } };
  const migrated = normalizeSetting(legacy as unknown as SettingCompat);
  expect(migrated.deviceName).toBe("随身手机");
  expect(migrated.collaboration).toEqual({ customMetadata: "保留" });
  const saved = JSON.parse(JSON.stringify({ ...migrated, deviceName: "平板" }));
  expect(normalizeSetting(saved).deviceName).toBe("平板");
});
