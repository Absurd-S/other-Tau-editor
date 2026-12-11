import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "vite";

test("关闭 AI 时产物不包含对话页面和宿主笔记工具实现", async () => {
  const previous = process.env.TAU_MOBILE_ENABLE_AI;
  process.env.TAU_MOBILE_ENABLE_AI = "0";
  let renderedModules = [];
  try {
    await build({
      root: fileURLToPath(new URL("../", import.meta.url)),
      logLevel: "silent",
      build: { write: false, reportCompressedSize: false },
      plugins: [
        {
          name: "check-mobile-ai-isolation",
          generateBundle(_options, bundle) {
            renderedModules = Object.values(bundle)
              .filter(item => item.type === "chunk")
              .flatMap(chunk =>
                Object.entries(chunk.modules)
                  .filter(([, details]) => details.renderedLength > 0)
                  .map(([id]) => id.replaceAll("\\", "/"))
              );
          },
        },
      ],
    });
    assert.ok(
      renderedModules.some(id => id.endsWith("/apps/mobile/src/main.tsx")),
      "必须检查真实移动端入口的非空产物"
    );
    const leaked = renderedModules.filter(id =>
      /\/apps\/mobile\/src\/(features\/aiChat\/|services\/aiChat\/(noteTools|hostTools|chatController)\.)/.test(
        id
      )
    );
    assert.deepEqual(leaked, [], `非 AI 构建包含 AI 实现：${leaked.join(", ")}`);
  } finally {
    if (previous === undefined) delete process.env.TAU_MOBILE_ENABLE_AI;
    else process.env.TAU_MOBILE_ENABLE_AI = previous;
  }
});
