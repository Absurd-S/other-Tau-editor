// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { fetchValidationControl } from "./control";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// 真机恢复网络时的Load failed曾令验收脚本退出，错误报告又污染了被测资料库。
it("控制通道短暂断连与503后恢复同一份报告，不改变报告内容", async () => {
  vi.useFakeTimers();
  const replies = [
    new TypeError("Load failed"),
    new Response(null, { status: 503 }),
    new Response("ok"),
  ];
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", async (_url: URL, input: RequestInit) => {
    requests.push(input);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (!reply) throw new Error("unexpected request");
    return reply;
  });
  const input = { method: "POST", body: JSON.stringify({ status: "capacity-ready" }) };
  const pending = fetchValidationControl(
    new URL("http://localhost/validation/report/capacity"),
    input
  );
  await vi.runAllTimersAsync();
  expect(await (await pending).text()).toBe("ok");
  expect(requests.length).toBeGreaterThan(1);
  expect(
    requests.every(request => request.body === input.body && request.method === input.method)
  ).toBe(true);
});

it("控制材料被明确拒绝时直接失败，不反复发送错误请求", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 400 }));
  vi.stubGlobal("fetch", fetch);
  await expect(
    fetchValidationControl(new URL("http://localhost/validation/report/capacity"))
  ).rejects.toThrow("400");
  expect(fetch).toHaveBeenCalledOnce();
});

it("控制通道持续不可用时有界退出并保留原始网络错误", async () => {
  vi.useFakeTimers();
  const failure = new TypeError("Load failed");
  vi.stubGlobal("fetch", async () => {
    throw failure;
  });
  const pending = fetchValidationControl(
    new URL("http://localhost/validation/report/capacity")
  ).catch(error => error);
  await vi.runAllTimersAsync();
  expect(await pending).toBe(failure);
  expect(vi.getTimerCount()).toBe(0);
});
