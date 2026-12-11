import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import { decodeQrFromImageData } from "../qr-code";
import { QrCodeSvg } from "../QrCodeSvg";

describe("qr-code round-trip", () => {
  it.each([false, true])("从生产 SVG 完整还原配对信息（长配对码：%s）", async extended => {
    const payload = JSON.stringify({
      epoch: "ep_01J9A8K2M4",
      format: "tau-replica-pairing",
      profileHash: "a".repeat(64),
      schemaRevision: 42,
      sourceId: extended ? `src_${"abcd".repeat(50)}` : "src_9f8c2a11",
      version: 1,
      ...(extended
        ? {
            dataScope: { schemaRevision: 41, profile: "b".repeat(64) },
            schemaHistory: "c".repeat(64),
          }
        : {}),
    });
    const svg = renderToStaticMarkup(
      createElement(QrCodeSvg, { value: payload, size: 512, label: "Pairing" })
    );
    const { data, info } = await sharp(Buffer.from(svg))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const rgba = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
    expect(decodeQrFromImageData(rgba, info.width, info.height)).toBe(payload);
  });
});
