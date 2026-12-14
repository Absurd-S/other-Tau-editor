import { expect, it, vi } from "vitest";
import { createImageFile, resolveImageInputFile } from "../image-generation";

it("将 data URL 解析为原始 MIME 与字节", async () => {
  const file = await resolveImageInputFile("data:image/png;base64,AQID");
  expect(file.type).toBe("image/png");
  expect(await file.arrayBuffer()).toEqual(new Uint8Array([1, 2, 3]).buffer);
  expect(createImageFile(new Uint8Array([1]), "image/webp").name).toMatch(/\.webp$/);
});

it("远程下载接收取消信号，本地读取后拒绝迟到数据", async () => {
  const controller = new AbortController();
  const fetchBinary = vi.fn(async () => ({ data: new Uint8Array([1]), mimeType: "image/jpeg" }));
  await resolveImageInputFile("https://test/image", { fetchBinary }, controller.signal);
  expect(fetchBinary).toHaveBeenCalledWith("https://test/image", controller.signal);
  await expect(
    resolveImageInputFile(
      "/tmp/a.png",
      {
        resolveLocalMediaPath: vi.fn(async () => "/tmp/a.png"),
        getFileExtension: vi.fn(async () => "png"),
        readBinaryFile: vi.fn(async () => {
          controller.abort();
          return new Uint8Array([1]);
        }),
      },
      controller.signal
    )
  ).rejects.toMatchObject({ name: "AbortError" });
});

it("同步图片继续编辑时不依赖缓存文件后缀", async () => {
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    ),
    c => c.charCodeAt(0)
  );
  const file = await resolveImageInputFile("tau-resource:" + "1".repeat(64), {
    readBinaryFile: async () => bytes,
  });
  expect(file.type).toBe("image/png");
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
});
