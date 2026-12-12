import useSettingStore from "@/stores/useSettingStore";
import { useDatabaseCommands } from "@/hooks/useDatabaseCommands";
import type { DatabaseReplicaNotice } from "../shared/database-reads";
import { connectDesktopI18n } from "./app/i18n/connect";
import { PluginEnvironmentProvider } from "@tau/plugins/environment-host";
import { desktopPluginEnvironment } from "@/app/plugins/environment";
import { useState, useEffect, useMemo } from "react";
import { RouterProvider } from "react-router-dom";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import {
  EditDatabaseDepsProvider,
  RemoteVideoDepsProvider,
  type UseEditDatabaseDeps,
} from "@tau/shared";

import useSyncFont from "@/hooks/useSyncFont.ts";
import { useDesktopRemoteVideoDeps } from "@/hooks/useDesktopRemoteVideoDeps";
import { useSyncPageMargin } from "@/hooks/usePageMargin";
import useSearchWarmUp from "@/hooks/useSearchWarmUp";
import { useItemUpdateListener } from "@/hooks/useItemUpdateListener";
import useArticleDeletedCleanup from "@/hooks/useArticleDeletedCleanup";
import useSyncSetting from "@/hooks/useSyncSetting";
import { useInitChatData } from "@/hooks/useInitChatData";
import { WindowFocusContext } from "@/hooks/useWindowFocus";
import AutoSyncManager from "@/components/AutoSyncManager";
import { MediaModalHost } from "@/editor-providers/mediaModalHost";
import ConversationFlashcardModal from "@/features/flashcards/components/ConversationFlashcardDialog";
import GlobalFindBar from "@/components/GlobalFindBar";
import { DocumentExitDialog } from "@/app/DocumentExitDialog";

import { on, off } from "@/electron";
import { platform } from "@/platform";
import {
  getDataTableDetail,
  updateDataTable,
  updateDataTableChanges,
  updateDataTableView,
  createDataTableView,
  deleteDataTableView,
  setActiveDataTableView,
  reorderDataTableViews,
} from "@/commands";

import { router } from "@/router.tsx";

const Application = () => {
  useEffect(() => connectDesktopI18n(), []);
  useEffect(() => desktopPluginEnvironment.connect(), []);
  useSyncSetting();
  useItemUpdateListener();
  useArticleDeletedCleanup();
  useSyncFont();
  useSyncPageMargin();
  useSearchWarmUp();
  useInitChatData(); // 全局初始化聊天数据

  const [isFocused, setIsFocused] = useState(true);

  const editDatabaseDeps: UseEditDatabaseDeps = useMemo(
    () => ({
      getDataTableDetail,
      updateDataTable,
      updateDataTableChanges,
      updateDataTableView,
      createDataTableView,
      deleteDataTableView,
      setActiveDataTableView: async (tableId, viewId) => {
        const result = await setActiveDataTableView(tableId, viewId);
        return result !== null;
      },
      reorderDataTableViews,
    }),
    []
  );

  const databaseName = useSettingStore(state => state.setting.database.active);
  const { commands: scopedEditDatabaseDeps, connectionId } = useDatabaseCommands(
    editDatabaseDeps,
    databaseName
  );
  const connectedEditDatabaseDeps = useMemo<UseEditDatabaseDeps>(
    () => ({
      ...scopedEditDatabaseDeps,
      subscribe(changed) {
        const receive = (_event: unknown, notice: DatabaseReplicaNotice) => {
          if (
            notice.databaseName.replace(/\.db$/, "") === databaseName.replace(/\.db$/, "") &&
            notice.connectionId === connectionId &&
            notice.tables.some(table =>
              ["data_tables", "data_table_views", "data_table_queries"].includes(table)
            )
          )
            changed();
        };
        on("database:replica-committed", receive);
        return () => off("database:replica-committed", receive);
      },
    }),
    [scopedEditDatabaseDeps, databaseName, connectionId]
  );

  const remoteVideoDeps = useDesktopRemoteVideoDeps();

  useEffect(() => {
    return platform.window.onFocusChange(setIsFocused);
  }, []);

  useEffect(() => {
    const handleVideoNoteDeleted = ({ videoNoteId }: { videoNoteId?: number }) => {
      if (!videoNoteId) {
        return;
      }
      try {
        localStorage.removeItem(`video_note_subtitle_mounted_${videoNoteId}`);
      } catch (error) {
        console.warn("清理视频字幕挂载状态失败:", error);
      }
    };

    on("video-note:deleted", handleVideoNoteDeleted);
    return () => {
      off("video-note:deleted", handleVideoNoteDeleted);
    };
  }, []);

  return (
    <PluginEnvironmentProvider source={desktopPluginEnvironment}>
      <WindowFocusContext.Provider value={isFocused}>
        <RemoteVideoDepsProvider deps={remoteVideoDeps}>
          <EditDatabaseDepsProvider deps={connectedEditDatabaseDeps}>
            <div
              style={{
                height: "100%",
                fontSize: "var(--font-size)",
                color: "var(--tau-ink-1)",
              }}
            >
              <AutoSyncManager />
              <DocumentExitDialog />
              <MediaModalHost />
              <ConversationFlashcardModal />
              <DndProvider backend={HTML5Backend}>
                <GlobalFindBar />
                <RouterProvider router={router} />
              </DndProvider>
            </div>
          </EditDatabaseDepsProvider>
        </RemoteVideoDepsProvider>
      </WindowFocusContext.Provider>
    </PluginEnvironmentProvider>
  );
};

export default Application;
