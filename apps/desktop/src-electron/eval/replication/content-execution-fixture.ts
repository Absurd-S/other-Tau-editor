import { vi } from "vitest";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { build, createServer } from "vite";
import { chromium } from "@playwright/test";
import { contentExecutor } from "../../main/services/content-execution";
import { getContentPluginArtifacts } from "../../main/services/plugin-content-artifacts";
import type { ContentExecutionEnvelope } from "../../../shared/content-execution";

export async function openContentExecutionFixture(root: string) {
  const site = join(root, "content-browser");
  await build({
    configFile: false,
    root: resolve("."),
    logLevel: "error",
    resolve: { alias: { "@": resolve("src") } },
    build: { outDir: site, rolldownOptions: { input: resolve("content-runtime.html") } },
  });
  const server = await createServer({
    configFile: false,
    root: site,
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("内容转换验收端口未就绪");
    browser = await chromium.launch({
      headless: true,
      channel: process.env.TAU_BROWSER_CHANNEL ?? "msedge",
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/content-runtime.html`);
    await page.waitForFunction(
      () => typeof Reflect.get(globalThis, "tauContentExecute") === "function"
    );
    const spy = vi
      .spyOn(contentExecutor, "execute")
      .mockImplementation(<T>(request: ContentExecutionEnvelope["request"]) => {
        const artifacts = getContentPluginArtifacts();
        const envelope: ContentExecutionEnvelope = {
          request,
          artifacts,
          hash: createHash("sha256")
            .update(JSON.stringify(artifacts.map(artifact => artifact.manifest)))
            .digest("hex"),
        };
        return page.evaluate(envelope => {
          const execute = Reflect.get(globalThis, "tauContentExecute") as (
            input: ContentExecutionEnvelope
          ) => unknown;
          return execute(envelope);
        }, envelope) as Promise<T>;
      });
    return async () => {
      spy.mockRestore();
      await browser?.close();
      await server.close();
    };
  } catch (error) {
    await browser?.close();
    await server.close();
    throw error;
  }
}
