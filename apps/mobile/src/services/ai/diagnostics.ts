type Failure = { code: string; message: string };

function httpStatus(message: string) {
  const match =
    /(?:^\s*|\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bstatus(?: code)?[ :=]+|\()([45]\d\d)\b/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

export function aiFailureKind({ code, message }: Failure) {
  if (code === "AI_LIBRARY_CHANGED" || code === "AI_LIBRARY_BUSY") return "library";
  if (code === "AI_MODEL_UNAVAILABLE" || code === "AI_MODEL_METADATA_INCOMPLETE") return "model";
  const status = httpStatus(message);
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|invalid.*api.?key|incorrect api key|认证|鉴权/i.test(message)
  )
    return "auth";
  if (status === 402 || /insufficient[_ ](?:quota|balance)|余额|欠费/i.test(message))
    return "balance";
  if (status === 429 || /rate.?limit|too many requests|限流/i.test(message)) return "rate";
  if (/model[_ ]not[_ ]found|模型不存在|unknown model/i.test(message)) return "model";
  if (status === 408 || status === 504) return "timeout";
  if (status) return "http";
  if (/超时|timeout|timed out/i.test(message)) return "timeout";
  if (/网络地址无效|提供方地址|HTTP\(S\) 地址/i.test(message)) return "address";
  if (/读取失败|上传失败|响应头|请求已结束/i.test(message)) return "transfer";
  if (
    /network|fetch failed|failed to fetch|connection error|econn|断网|网络连接|连接提供方失败/i.test(
      message
    )
  )
    return "network";
  return code === "AI_TRANSPORT_FAILED" ? "provider" : "other";
}

/** 服务商可能回显请求正文和凭据，反馈日志只记录分类与状态码。 */
export function reportAiFailure(stage: "chat" | "refresh" | "generate", error: Failure) {
  console.warn("[ai] 请求失败", {
    stage,
    code: /^AI_[A-Z_]{1,48}$/.test(error.code) ? error.code : "unknown",
    kind: aiFailureKind(error),
    status: httpStatus(error.message),
  });
}

export function containsAiCredential(message: string) {
  return /(?:api[-_ ]?key|authorization|cookie|token|secret|password)(?![a-z0-9])|密钥|密鑰|密碼|密码/i.test(
    message
  );
}

export function aiErrorDetail(message: string) {
  if (containsAiCredential(message) || aiFailureKind({ code: "", message }) === "auth")
    return "***";
  return message
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/\b(?:Bearer\s+|sk-)[\w./+=-]+/gi, "***")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 320);
}
