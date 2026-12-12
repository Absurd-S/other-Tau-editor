import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { createThemeBootstrapScript } from "@tau/themes";

const host = process.env.TAURI_DEV_HOST;

function resolveMobileAiEnabled(env = process.env): boolean {
  const raw = env.TAU_MOBILE_ENABLE_AI?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return env.TAURI_ENV_PLATFORM !== "ios";
}

// https://vite.dev/config/
export default defineConfig(async ({ mode }) => {
  const aiEnabled = resolveMobileAiEnabled();
  const replicaApplication =
    mode === "plugin-validation" &&
    process.env.TAU_PLUGIN_VALIDATION_SUITE === "replication-application";
  return {
    build: {
      target: ["chrome107", "edge107", "firefox104", "safari16"],
      // 共用模块分块后仍按源码依赖初始化，避免提前调用尚未赋值的CommonJS包装器。
      rolldownOptions: {
        output: { strictExecutionOrder: true },
        // 关闭 AI 时允许移除仅由编译期分支引用的适配器，保留其他模块的初始化顺序。
        treeshake: aiEnabled
          ? undefined
          : {
              moduleSideEffects: [
                {
                  test: /\/apps\/mobile\/src\/app\/plugins\/ai(-chat|-mcp|-skills)?\.ts$/,
                  sideEffects: false,
                },
                {
                  test: /\/apps\/mobile\/src\/services\/(flashcardJudgement|speechRefinement)\.ts$/,
                  sideEffects: false,
                },
                {
                  test: /\/packages\/ai\/src\/(flashcards|tool-identity)\.ts$/,
                  sideEffects: false,
                },
              ],
            },
      },
    },
    define: {
      __TAU_MOBILE_AI_ENABLED__: JSON.stringify(aiEnabled),
      __TAU_REPLICA_APPLICATION_URL__: JSON.stringify(
        replicaApplication ? (process.env.TAU_REPLICA_APPLICATION_URL ?? "") : ""
      ),
      __TAU_REPLICA_APPLICATION_RECORDING__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_RECORDING === "1",
      __TAU_REPLICA_APPLICATION_CAPTURE__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_CAPTURE === "1",
      __TAU_REPLICA_APPLICATION_MEDIA__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_MEDIA === "1",
      __TAU_REPLICA_APPLICATION_CAPACITY__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_CAPACITY === "1",
      __TAU_REPLICA_APPLICATION_PLUGIN_SDK__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_PLUGIN_SDK === "1",
      __TAU_PLUGIN_VALIDATION_SUITE__: JSON.stringify(
        mode === "plugin-validation" ? (process.env.TAU_PLUGIN_VALIDATION_SUITE ?? "basic") : ""
      ),
      __TAU_PLUGIN_VALIDATION_SOURCES__:
        mode === "plugin-validation" && !process.env.TAU_PLUGIN_VALIDATION_SOURCE_URL
          ? readFileSync(
              process.env.TAU_PLUGIN_VALIDATION_SOURCES ??
                path.resolve(__dirname, "../../output/plugin-portability-validation/sources.json"),
              "utf8"
            )
          : "[]",
      __TAU_PLUGIN_VALIDATION_SOURCE_URL__: JSON.stringify(
        mode === "plugin-validation" ? (process.env.TAU_PLUGIN_VALIDATION_SOURCE_URL ?? "") : ""
      ),
    },
    plugins: [
      {
        // 首帧前应用两端共用的主题偏好。
        name: "tau-theme-bootstrap",
        transformIndexHtml: () => [
          {
            tag: "script",
            children: createThemeBootstrapScript(),
            injectTo: "head-prepend",
          },
        ],
      },
      react(),
      tailwindcss(),
    ],
    resolve: {
      dedupe: [
        "react",
        "react-dom",
        "slate",
        "slate-react",
        "react-dnd",
        "react-dnd-html5-backend",
        "lucide-react",
      ],
      alias: {
        ...(replicaApplication
          ? {
              "@tau/db-schema/main-replication": path.resolve(
                __dirname,
                "validation/host/main-policies.ts"
              ),
            }
          : {}),
        ...(!aiEnabled
          ? {
              "@/pages.ai": path.resolve(__dirname, "src/pages.ai.disabled.ts"),
              "@/components/activeChatActivity.ai": path.resolve(
                __dirname,
                "src/components/activeChatActivity.ai.disabled.ts"
              ),
              "@/services/ai/hostConfiguration": path.resolve(
                __dirname,
                "src/services/ai/hostConfiguration.disabled.ts"
              ),
              "@/features/settings/components/overview.ai": path.resolve(
                __dirname,
                "src/features/settings/components/overview.ai.disabled.ts"
              ),
            }
          : {}),
        "@": path.resolve(__dirname, "src"),
        "@validation": path.resolve(__dirname, "validation"),
        react: path.resolve(__dirname, "node_modules/react"),
        "react-dom": path.resolve(__dirname, "node_modules/react-dom"),
        "react/jsx-runtime": path.resolve(__dirname, "node_modules/react/jsx-runtime.js"),
      },
    },

    // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
    //
    // 1. prevent Vite from obscuring rust errors
    clearScreen: false,
    // 2. tauri expects a fixed port, fail if that port is not available
    server: {
      // Windows 上 Hyper-V 动态保留端口段覆盖了 1346-1547（含 1420），改用 2420 避开
      port: 2420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: "ws",
            host,
            port: 2421,
          }
        : undefined,
      watch: {
        // 3. tell Vite to ignore watching `src-tauri`
        ignored: ["**/src-tauri/**"],
      },
    },
  };
});
