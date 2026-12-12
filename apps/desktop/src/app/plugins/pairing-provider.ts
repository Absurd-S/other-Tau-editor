import type { PluginContext, ProviderForm } from "@tau/plugins";
import { createMemoryStorage, PluginHost } from "@tau/plugins/host";
import { RendererSyncRegistry, RendererUploadRegistry } from "@tau/plugins/provider-host";
import { desktopFetch } from "@/commands/fetch";
import { loadLocalPlugin } from "@/commands/plugin-local";
import { desktopWebSocket } from "@/commands/plugin-websocket";
import type { DesktopPluginManifest } from "../../../shared/plugin-package";
import { PAIRING_WORKSPACE_PREFIX } from "../../../shared/sync-renderer";
import { pluginWindowPackageKey } from "../../../shared/plugin-window-values";
import { desktopPluginEnvironment } from "./environment";
import { registerPluginPackage } from "./package-loader";
import { connectSyncRenderer, markSyncRendererReady } from "./sync-bridge";

export interface PairingProvider {
  context: PluginContext;
  form: ProviderForm;
  title: string;
}

/** 建库前只激活选中的同步插件，不分配业务库或启动工作区插件。 */
export async function openPairingProvider(manifest: DesktopPluginManifest, signal: AbortSignal) {
  signal.throwIfAborted();
  const workspace = PAIRING_WORKSPACE_PREFIX + crypto.randomUUID();
  const sync = new RendererSyncRegistry();
  let provider: PairingProvider | undefined;
  const host = new PluginHost({
    workspaceId: workspace,
    environmentSource: desktopPluginEnvironment,
    storage: createMemoryStorage(),
    fetch: desktopFetch,
    websocket: desktopWebSocket,
    sync,
    // WebDAV 等插件会在同一次激活中注册上传能力。
    upload: new RendererUploadRegistry(),
    settings: {
      register(context, definition) {
        if (definition.target === "sync" && definition.form)
          provider = { context, form: definition.form, title: definition.title };
        return {
          id: `plugin:${context.pluginId}:${definition.id}`,
          open: async () => undefined,
          dispose() {
            if (definition.target === "sync") provider = undefined;
          },
        };
      },
    },
  });
  const disconnect = connectSyncRenderer(sync);
  const close = () => {
    signal.removeEventListener("abort", close);
    disconnect();
    void host.dispose().catch(error => console.warn("配对插件清理失败", error));
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    registerPluginPackage(
      host,
      manifest,
      async () => loadLocalPlugin(manifest.id, await pluginWindowPackageKey({ manifest })),
      async () => (await import("./shared-modules")).sharedPluginModules
    );
    await host.enable(manifest.id);
    signal.throwIfAborted();
    if (!provider || !sync.list().some(item => item.context.pluginId === manifest.id)) {
      close();
      return;
    }
    await markSyncRendererReady(workspace, () => !signal.aborted);
    signal.throwIfAborted();
    return provider;
  } catch (error) {
    if (!signal.aborted) close();
    throw error;
  }
}
