/** 验收控制通道的短暂断连不能生成用户事实或中止仍在运行的同步。 */
export async function fetchValidationControl(url: URL, input: RequestInit = {}): Promise<Response> {
  for (let attempt = 0; attempt < 4; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(10000), ...input });
    } catch (error) {
      if (
        attempt === 3 ||
        !(error instanceof Error) ||
        !["TypeError", "AbortError", "TimeoutError"].includes(error.name)
      )
        throw error;
    }
    if (response) {
      if (response.ok) return response;
      if (response.status < 500 || attempt === 3)
        throw new Error(`验收控制通道失败：${response.status}`);
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error("验收控制通道不可用");
}
