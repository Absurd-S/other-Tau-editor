export const DEVICE_NAME_MAX_LENGTH = 40;

// 协作服务限制长度，设备声明还要求文本可无损编码为 UTF-8。
export function normalizeDeviceName(value: unknown): string | undefined {
  const name = typeof value === "string" ? value.trim() : "";
  if (
    !name ||
    name.length > DEVICE_NAME_MAX_LENGTH ||
    name.includes("\0") ||
    /[\ud800-\udfff]/u.test(name)
  )
    return undefined;
  return name;
}
