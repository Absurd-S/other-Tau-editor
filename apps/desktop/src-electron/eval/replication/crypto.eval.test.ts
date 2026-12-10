// @vitest-environment jsdom
import { createHash as nodeHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { createHash } from "@tau/database-replication/crypto";
import { isReplicaBytes } from "@tau/database-replication/bytes";
import { runInNewContext } from "node:vm";

it("字节准入接纳真实跨运行域视图，拒绝伪造标签、宽整数视图和 JSON 冒充", () => {
  expect(isReplicaBytes(Buffer.from([0, 255]))).toBe(true);
  expect(isReplicaBytes(runInNewContext("new Uint8Array([0,255])"))).toBe(true);
  const forged = new Uint16Array([255]);
  Object.defineProperty(forged, Symbol.toStringTag, { value: "Uint8Array" });
  for (const value of [
    forged,
    new Uint8ClampedArray(1),
    new DataView(new ArrayBuffer(1)),
    { constructor: { name: "Uint8Array" }, buffer: new ArrayBuffer(1), byteLength: 1 },
  ])
    expect(isReplicaBytes(value)).toBe(false);
});

it.each([[], [0, 128, 255], [239, 187, 191, 228, 184, 173, 0]].map(values => ({ values })))(
  "共享 SHA 保留跨运行域 Buffer 的字节范围及流式更新",
  ({ values }) => {
    const padded = Buffer.from([91, ...values, 93]);
    const bytes = padded.subarray(1, padded.length - 1);
    const expected = nodeHash("sha256").update(bytes).digest("hex");
    const actual = createHash("sha256");
    actual.update(bytes.subarray(0, 1));
    actual.update(bytes.subarray(1));
    expect(actual.digest("hex")).toBe(expected);
  }
);
