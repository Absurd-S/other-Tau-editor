import ReactDOM from "react-dom/client";
import { useLayoutEffect, type ReactNode } from "react";
import dayjs from "dayjs";
import "dayjs/locale/zh-cn";

import "./init";
import { connectPomodoroAudio } from "./features/pomodoro/background-audio";
import { isMainWindow, isMarkdownWindow } from "./utils/window-role";
// 命令契约桥装配须早于异步加载的应用模块。
import "./commands/contracts/install";
import "./tailwind.css";
import "./app/base.css";
// 插件设置页的外观预览也复用这套样式，所以随主入口全局加载。
import "./app/text-decorations.css";
import { hydrateCachedWindowFont } from "./hooks/applyWindowFont";
import { appTranslator } from "./app/i18n/messages";
import { StartupScreen, type StartupScreenProps } from "./app/StartupScreen";
import { recordPerfStage } from "./utils/perf-observer";
import { reactRootErrorHandlers } from "./utils/console-logger";

// 首帧挂载前先恢复本地缓存的用户字体与字号，使启动界面与主应用排版一致。
hydrateCachedWindowFont();
if (isMainWindow()) connectPomodoroAudio();
dayjs.locale("zh-cn");

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("找不到 #root 挂载节点");
const root = ReactDOM.createRoot(rootElement, reactRootErrorHandlers);

if (isMarkdownWindow()) {
  void bootstrapMarkdownWindow().catch(error => {
    console.error("Markdown 窗口启动失败", error);
    renderStartup({ title: appTranslator.t("startup.failed"), error: true });
  });
} else {
  // 先挂载统一启动界面，避免后台模块和编辑器扩展加载期间出现白屏。
  renderStartup({ title: appTranslator.t("startup.preparing") });
  void bootstrap().catch(error => {
    console.error("应用启动失败", error);
    renderStartup({ title: appTranslator.t("startup.failed"), error: true });
  });
}

async function bootstrapMarkdownWindow() {
  const startedAt = performance.now();
  const [
    { useBackendWebsocketStore },
    { QueryClientProvider },
    { queryClient },
    { default: MarkdownWindowApp },
  ] = await Promise.all([
    import("@/stores/useBackendWebsocketStore"),
    import("@tanstack/react-query"),
    import("./queryClient"),
    import("@/features/markdown-window/MarkdownWindowApp"),
  ]);
  recordPerfStage("startup:dynamic-imports", startedAt);
  useBackendWebsocketStore.getState().initClient();
  root.render(
    <StartupCommit startedAt={startedAt}>
      <QueryClientProvider client={queryClient}>
        <MarkdownWindowApp />
      </QueryClientProvider>
    </StartupCommit>
  );
  recordPerfStage("startup:bootstrap-ready", startedAt);
}

async function bootstrap() {
  const startedAt = performance.now();
  const [{ waitForLibraryMigration }, { LibraryMigrationStartup }] = await Promise.all([
    import("./features/library-storage/startup-migration"),
    import("./features/library-storage/startup"),
  ]);
  let showedMigration = false;
  await waitForLibraryMigration(operation => {
    showedMigration = true;
    root.render(<LibraryMigrationStartup operation={operation} />);
  });
  if (showedMigration) renderStartup({ title: appTranslator.t("startup.preparing") });

  // 应用模块全部改为首帧之后加载，保留原有初始化顺序与依赖关系。
  const [
    { useBackendWebsocketStore },
    { default: useDynamicExtensionsStore },
    { QueryClientProvider },
    { default: App },
    { initializeTooling },
    { initToolCallRenderers },
    { useContentEditReviewSessionStore, initSuggestionFollowUps, ensureContentEditReviewReady },
    { queryClient },
    { initializeContentPlugins },
    { DesktopPluginServicesProvider },
  ] = await Promise.all([
    import("@/stores/useBackendWebsocketStore"),
    import("@/stores/useDynamicExtensionsStore"),
    import("@tanstack/react-query"),
    import("@/App.tsx"),
    import("@/tools"),
    import("@/tool-call-renderers"),
    import("@/services/content-editing"),
    import("./queryClient"),
    import("./app/plugins/content-plugin-bootstrap"),
    import("./app/plugins/ServiceProvider"),
  ]);

  recordPerfStage("startup:dynamic-imports", startedAt);
  useBackendWebsocketStore.getState().initClient();
  initializeTooling();
  initToolCallRenderers();
  try {
    await ensureContentEditReviewReady();
    useContentEditReviewSessionStore.getState().cleanupStalePendingSessions();
  } catch (error) {
    console.warn("[content-edit-cache] 提案缓存初始化失败，将在编辑时重试", error);
  }
  initSuggestionFollowUps();

  const extensionsStartedAt = performance.now();
  await useDynamicExtensionsStore.getState().initExtensions();
  recordPerfStage("startup:editor-extensions", extensionsStartedAt);

  const pluginsStartedAt = performance.now();
  await initializeContentPlugins(progress => {
    renderStartup({
      title: appTranslator.t("startup.loadingPlugins"),
      detail: progress.name,
      progress: { current: progress.current, total: progress.total },
    });
  });
  recordPerfStage("startup:content-plugins", pluginsStartedAt);

  root.render(
    <StartupCommit startedAt={startedAt}>
      <QueryClientProvider client={queryClient}>
        <DesktopPluginServicesProvider>
          <App />
        </DesktopPluginServicesProvider>
      </QueryClientProvider>
    </StartupCommit>
  );
  recordPerfStage("startup:bootstrap-ready", startedAt);
}

function StartupCommit({ startedAt, children }: { startedAt: number; children: ReactNode }) {
  useLayoutEffect(() => recordPerfStage("startup:renderer-ready", startedAt), [startedAt]);
  return children;
}

function renderStartup(props: StartupScreenProps) {
  root.render(<StartupScreen {...props} />);
}
