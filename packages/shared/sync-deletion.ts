/** 仅在调用 deleteObjects 的边界把服务商错误转换为跨进程可识别的错误码。 */
export function syncDeletionError(error: unknown): unknown {
  const field = (value: unknown, key: string): unknown =>
    value && typeof value === "object" ? Reflect.get(value, key) : undefined;
  const status =
    field(error, "status") ??
    field(error, "statusCode") ??
    field(field(error, "$metadata"), "httpStatusCode") ??
    field(field(error, "response"), "status");
  const message = typeof error === "string" ? error : field(error, "message");
  if (
    String(status) === "403" ||
    [field(error, "code"), field(error, "Code"), field(error, "name"), message].some(
      value =>
        typeof value === "string" &&
        /\b(?:AccessDenied|Forbidden|REPLICA_DELETE_FORBIDDEN|REPLICA_HTTP_403|403)\b/i.test(value)
    )
  )
    return new Error("REPLICA_DELETE_FORBIDDEN");
  return error;
}
