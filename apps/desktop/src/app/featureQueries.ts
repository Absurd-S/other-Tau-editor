/**
 * 功能开关数据：随工作区保存（主库 workspace_preferences）。改动先写缓存再落库，失败回滚。
 * 读不到时按全部打开处理，不挡住主界面。
 */

import { featureTranslator } from "./features.i18n";
import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "@tau/ui";
import * as preferenceCommands from "@/commands/workspace-preferences";
import { useDatabaseQuery } from "@/hooks/useDatabaseQuery";
import { useDatabaseCommands } from "@/hooks/useDatabaseCommands";
import useSettingStore from "@/stores/useSettingStore";
import { databaseQueryKey } from "@/services/command-context";
import type { WorkspacePreferences } from "@/types/workspace-preferences";
import { isFeatureEnabled } from "./features";

const PREFERENCES_KEY = ["workspace", "preferences"] as const;
const EMPTY: readonly string[] = [];

export function useWorkspacePreferences() {
  const databaseName = useSettingStore(state => state.setting.database.active);
  const { connectionId } = useDatabaseCommands(preferenceCommands, databaseName);
  return useDatabaseQuery(
    preferenceCommands,
    { databaseName, connectionId },
    {
      queryKey: databaseQueryKey([...PREFERENCES_KEY, databaseName], connectionId),
      queryFn: commands => commands.getWorkspacePreferences(),
      refetchOnWindowFocus: true,
    }
  );
}

export function useSaveWorkspacePreferences() {
  const queryClient = useQueryClient();
  const databaseName = useSettingStore(state => state.setting.database.active);
  const { commands, connectionId } = useDatabaseCommands(preferenceCommands, databaseName);
  const key = databaseQueryKey([...PREFERENCES_KEY, databaseName], connectionId);
  return (patch: Partial<WorkspacePreferences>): Promise<boolean> => {
    const previous = queryClient.getQueryData<WorkspacePreferences>(key);
    if (previous) queryClient.setQueryData(key, { ...previous, ...patch });
    return commands.saveWorkspacePreferences(patch).then(
      saved => {
        queryClient.setQueryData(key, saved);
        return true;
      },
      () => {
        queryClient.setQueryData(key, previous);
        toast.error(featureTranslator.t("error.save"));
        return false;
      }
    );
  };
}

export function useFeatures(): {
  disabled: readonly string[];
  isEnabled(id: string): boolean;
  setDisabled(next: string[]): Promise<boolean>;
} {
  const disabled = useWorkspacePreferences().data?.disabledFeatures ?? EMPTY;
  const save = useSaveWorkspacePreferences();
  const isEnabled = useCallback((id: string) => isFeatureEnabled(id, disabled), [disabled]);
  return {
    disabled,
    isEnabled,
    setDisabled: next => save({ disabledFeatures: next }),
  };
}

export function useFeatureEnabled(id: string): boolean {
  return useFeatures().isEnabled(id);
}
