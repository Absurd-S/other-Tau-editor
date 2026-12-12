import { getPluginNodeTypes, assertUniqueEditorCodecs } from "@tau/plugins/rendering";
import { evaluateDesktopPluginPackage } from "../../../shared/plugin-rendering";
import { version as appVersion } from "../../../package.json";
import { createMarkdownProcessor } from "@tau/markdown";
import { isElectron, off, on } from "@/electron";
import { getContentPluginStartup } from "@/commands/plugin-local";
import { getContentKit } from "@/services/editorKit";
import { desktopCodecComposition } from "@/utils/markdown";
import { desktopContentPlugins } from "../../../shared/content-plugins.ts";
import {
  STARTUP_PROGRESS_CHANNEL,
  type StartupProgressEvent,
} from "../../../shared/startup-progress";
import { bindPluginServiceRenderers } from "@tau/plugins/services-host";
import {
  addContentPlugin,
  initializeContentPluginState,
  setContentPluginIntent,
  setContentPluginError,
} from "./content-plugin-state";

export interface ContentPluginStartupProgress {
  phase: "scan" | "assemble";
  current: number;
  total: number;
  name?: string;
}

const nextFrame = () =>
  new Promise<void>(resolve => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });

/** 所有窗口在首次创建编辑器前固定贡献，不替换打开中的编辑器实例。 */
let startupTask: Promise<void> | undefined;
export function initializeContentPlugins(
  onProgress?: (progress: ContentPluginStartupProgress) => void
) {
  return (startupTask ??= prepareContentPlugins(onProgress).then(async () => {
    if (import.meta.env.DEV) {
      try {
        await (await import("./portable-development")).initializePortableDevelopment();
      } catch (error) {
        console.error("开发跨端插件加载失败", error);
      }
    }
  }));
}
async function prepareContentPlugins(
  onProgress?: (progress: ContentPluginStartupProgress) => void
) {
  const base = getContentKit();
  initializeContentPluginState(base.elementTypes);
  if (!isElectron) return;
  const handleScanProgress = (_event: unknown, payload: StartupProgressEvent) => {
    if (payload?.kind !== "content-plugins" || payload.total <= 0) return;
    onProgress?.({
      phase: payload.phase,
      current: payload.current,
      total: payload.total,
      name: payload.name,
    });
  };
  try {
    on(STARTUP_PROGRESS_CHANNEL, handleScanProgress);
    const snapshot = await getContentPluginStartup().finally(() =>
      off(STARTUP_PROGRESS_CHANNEL, handleScanProgress)
    );
    for (const [id, enabled] of Object.entries(snapshot.intents))
      setContentPluginIntent(id, enabled);
    for (const [id, error] of Object.entries(snapshot.errors)) setContentPluginError(id, error);
    if (!snapshot.artifacts.length) return;
    const { sharedPluginModules } = await import("./shared-modules");
    const total = snapshot.artifacts.length;
    let lastYieldAt = performance.now();
    for (let index = 0; index < total; index += 1) {
      const artifact = snapshot.artifacts[index];
      const id = artifact.manifest.id;
      onProgress?.({
        phase: "assemble",
        current: index + 1,
        total,
        name: artifact.manifest.name || id,
      });
      if (index === 0 || performance.now() - lastYieldAt >= 16) {
        await nextFrame();
        lastYieldAt = performance.now();
      }
      try {
        const definition = bindPluginServiceRenderers(
          evaluateDesktopPluginPackage(artifact, sharedPluginModules, appVersion)
        );
        const candidates = [
          ...desktopContentPlugins.extensions,
          ...(definition.editorExtensions ?? []),
        ];
        base.extend({ extensions: candidates });
        getPluginNodeTypes(definition);
        const codecs = [
          ...desktopCodecComposition,
          ...desktopContentPlugins.codecs,
          ...(definition.editorCodecs ?? []),
        ];
        assertUniqueEditorCodecs(codecs);
        createMarkdownProcessor({ codecs });
        if (artifact.css) {
          const style = document.createElement("style");
          style.dataset.tauEditorPlugin = id;
          style.textContent = artifact.css;
          document.head.append(style);
        }
        addContentPlugin(artifact, definition);
      } catch (error) {
        // 错误只存进界面状态，不留痕时用户只看到插件「消失」
        console.error("[content-plugin] 内容插件装配失败", { pluginId: id }, error);
        setContentPluginError(id, error);
      }
    }
  } catch (error) {
    console.error("内容插件启动扫描失败", error);
  }
}
