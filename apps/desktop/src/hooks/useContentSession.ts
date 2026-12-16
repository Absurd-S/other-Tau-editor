import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ContentSessionTarget } from "@tau/collaboration";
import useSettingStore from "@/stores/useSettingStore";
import { useHooksFeedbackI18n } from "@/hooks/i18n";
import useContentSessionStore, {
  contentSessionKey,
  openContentSession,
} from "@/stores/useContentSessionStore";
import { beginPerfOperation } from "@/utils/perf-trace";

export default function useContentSession(
  contentId?: number,
  source?: Omit<ContentSessionTarget, "contentId">
) {
  const databaseName = useSettingStore(state => state.setting.database.active);
  const key = contentSessionKey(databaseName, contentId || 0);
  const entry = useContentSessionStore(state => state.entries[key]);
  const revision = useContentSessionStore(state => state.revisions[key] ?? 0);
  const connection = useContentSessionStore(state => state.connections[databaseName] ?? 0);
  const [error, setError] = useState<string>();
  const { t } = useHooksFeedbackI18n();
  const loadFailed = useEffectEvent(() => t("content.loadFailed"));
  const sourceRef = useRef(source);
  sourceRef.current = source;
  useEffect(() => {
    if (!contentId) return;
    let active = true;
    const operation = beginPerfOperation("content.open", { contentId });
    void operation
      .stage("content.session", () =>
        openContentSession(databaseName, { contentId, ...sourceRef.current })
      )
      .then(() => {
        operation.end();
        if (active) setError(undefined);
      })
      .catch(failure => {
        operation.end("error");
        if (active) setError(failure instanceof Error ? failure.message : loadFailed());
      });
    return () => {
      active = false;
      operation.end("cancelled");
    };
  }, [contentId, databaseName, connection, revision, source?.sourceType, source?.sourceId]);
  return { entry, error, databaseName };
}
