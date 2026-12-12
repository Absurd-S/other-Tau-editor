import { useEffect, useState } from "react";
import { createHashRouter, RouterProvider } from "react-router-dom";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { RemoteVideoDepsProvider } from "@tau/shared";
import { connectDesktopI18n } from "@/app/i18n/connect";
import useSyncSetting from "@/hooks/useSyncSetting";
import useSyncFont from "@/hooks/useSyncFont";
import { useSyncPageMargin } from "@/hooks/usePageMargin";
import { useDesktopRemoteVideoDeps } from "@/hooks/useDesktopRemoteVideoDeps";
import { WindowFocusContext } from "@/hooks/useWindowFocus";
import GlobalFindBar from "@/components/GlobalFindBar";
import { RouteErrorPage } from "@/components/ErrorState/RouteErrorPage";
import { platform } from "@/platform";
import MarkdownWindowPage from "./MarkdownWindowPage";

const markdownRouter = createHashRouter([
  {
    path: "/markdown-window",
    element: <MarkdownWindowPage />,
    errorElement: <RouteErrorPage />,
  },
  {
    path: "*",
    element: <MarkdownWindowPage />,
    errorElement: <RouteErrorPage />,
  },
]);

/**
 * 本地 Markdown 文件窗口的轻量入口壳：只挂载设置/字体/页边距同步、全局查找与拖拽上下文，
 * 跳过资料库迁移、数据库编辑器扩展、AI 工具与内容插件扫描。
 */
export default function MarkdownWindowApp() {
  useEffect(() => connectDesktopI18n(), []);
  useSyncSetting();
  useSyncFont();
  useSyncPageMargin();

  const [isFocused, setIsFocused] = useState(true);
  const remoteVideoDeps = useDesktopRemoteVideoDeps();

  useEffect(() => platform.window.onFocusChange(setIsFocused), []);

  return (
    <WindowFocusContext.Provider value={isFocused}>
      <RemoteVideoDepsProvider deps={remoteVideoDeps}>
        <div
          style={{
            height: "100%",
            fontSize: "var(--font-size)",
            color: "var(--tau-ink-1)",
          }}
        >
          <DndProvider backend={HTML5Backend}>
            <GlobalFindBar />
            <RouterProvider router={markdownRouter} />
          </DndProvider>
        </div>
      </RemoteVideoDepsProvider>
    </WindowFocusContext.Provider>
  );
}
