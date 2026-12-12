import { normalizeDeviceName } from "@tau/shared/device-name";
import type { SettingCompat } from "../types";

export function mobileDeviceName(
  setting?: Pick<SettingCompat, "deviceName" | "collaboration"> | null
) {
  const name = normalizeDeviceName(setting?.deviceName);
  if (name) return name;
  const legacy = normalizeDeviceName(setting?.collaboration?.nickname);
  if (legacy && legacy !== "Tau 用户") return legacy;
  const agent = globalThis.navigator?.userAgent ?? "";
  if (/iPad/i.test(agent) || (/Macintosh/i.test(agent) && navigator.maxTouchPoints > 1))
    return "iPad";
  if (/iPhone|iPod/i.test(agent)) return "iPhone";
  return "Android";
}
