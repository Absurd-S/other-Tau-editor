// 远程 MCP JSON 批量导入页：支持粘贴 Claude Desktop / Cursor / VS Code 配置，
// 实时预览可导入项、同名覆盖与跳过的 stdio / SSE / 无效项；凭据仅提交给原生保存。

import { useMemo, useState } from "react";
import { Check, CircleAlert, LoaderCircle } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { cn } from "@tau/ui";
import { GroupLabel } from "../../components/GroupLabel";
import { PageHeaderTextButton } from "../../components/PageHeader";
import { toast } from "../../components/toast";
import { useAppContext } from "../../app/AppContext";
import { useNavigator } from "../../router";
import { chatCapabilities } from "../../services/aiChat/chatController";
import { connectCustomMcp, mutateCustomMcpServers } from "../../services/aiChat/customMcp";
import {
  createMcpServerId,
  maskHeaderValue,
  MAX_CUSTOM_MCP_SERVERS,
  MCP_IMPORT_EXAMPLE_JSON,
  parseMcpImportJson,
  type McpImportEntry,
  type McpImportIssue,
} from "../../services/aiChat/mcpJsonImport";
import { GroupCard, GroupNote } from "../settings/components/ui";
import { useDiscardGuard } from "../settings/storage/providerPage";
import { useDatabaseName } from "./data";
import { useMcpI18n, type McpUiContext } from "./mcp.i18n";
import { useApplyCustomServers } from "./sources";
import { Banner, CapabilityPage } from "./ui";

function issueText(issue: McpImportIssue, { t }: McpUiContext): string {
  if (issue.code === "unsupportedTransport") {
    return t("import.issue.unsupportedTransport", { transport: issue.transport });
  }
  if (issue.code === "headerInvalid") {
    return t("import.issue.headerInvalid", { name: issue.name });
  }
  return t(`import.issue.${issue.code}`);
}

export function McpImportPage() {
  const context = useMcpI18n();
  const { t } = context;
  const navigator = useNavigator();
  const client = useQueryClient();
  const databaseName = useDatabaseName();
  const applyServers = useApplyCustomServers();
  const existingServers = useAppContext().syncSettings.safeSetting?.mcpServers ?? [];

  const [jsonText, setJsonText] = useState("");
  const [deselected, setDeselected] = useState<Record<string, boolean>>({});
  const [importing, setImporting] = useState(false);

  const trimmed = jsonText.trim();
  const parsed = useMemo(
    () => (trimmed ? parseMcpImportJson(trimmed, existingServers) : null),
    [trimmed, existingServers]
  );

  const entries: McpImportEntry[] = parsed?.ok ? parsed.entries : [];
  const validEntries = entries.filter(entry => !entry.issue);
  const selectedEntries = validEntries.filter(entry => !deselected[entry.key]);

  const newServerCount = selectedEntries.filter(entry => !entry.overwriteId).length;
  const overflow = Math.max(0, existingServers.length + newServerCount - MAX_CUSTOM_MCP_SERVERS);

  const guard = useDiscardGuard(Boolean(trimmed) && !importing, () => {
    setJsonText("");
    setDeselected({});
  });

  const toggleEntry = (key: string) => {
    setDeselected(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const runImport = async () => {
    if (importing || selectedEntries.length === 0 || overflow > 0) return;
    setImporting(true);
    const takenIds = new Set(existingServers.map(server => server.id));
    let latestServers = existingServers;
    const savedIds: string[] = [];
    let failedCount = 0;
    let firstError = "";

    try {
      for (const entry of selectedEntries) {
        const id = entry.overwriteId ?? createMcpServerId(entry.name, takenIds);
        try {
          latestServers = await mutateCustomMcpServers({
            kind: "upsert",
            server: { id, name: entry.name, url: entry.url },
            headers: entry.headers,
          });
          savedIds.push(id);
        } catch (error) {
          failedCount += 1;
          if (!firstError) {
            firstError = error instanceof Error ? error.message : String(error);
          }
        }
      }

      if (savedIds.length > 0) {
        applyServers(latestServers);
        void client.invalidateQueries({ queryKey: ["ai-capabilities"] });
        // 导入后在后台发起连接，不阻塞回到列表页
        const toConnect = latestServers.filter(
          server => savedIds.includes(server.id) && server.enabled
        );
        if (toConnect.length > 0) {
          void chatCapabilities(databaseName)
            .then(service =>
              Promise.allSettled(
                toConnect.map(server => connectCustomMcp(service, databaseName, server))
              )
            )
            .then(() => client.invalidateQueries({ queryKey: ["ai-capabilities"] }))
            .catch(() => undefined);
        }
      }

      if (failedCount > 0) {
        toast.error(
          t("import.partialFailure", {
            imported: savedIds.length,
            failed: failedCount,
            reason: firstError || t("error.save"),
          })
        );
      } else {
        const skipped = entries.length - savedIds.length;
        toast.success(
          skipped > 0
            ? t("import.doneWithSkipped", { imported: savedIds.length, skipped })
            : t("import.done", { imported: savedIds.length })
        );
      }

      if (savedIds.length > 0 && failedCount === 0) {
        setJsonText("");
        void navigator.goBackBypassed("ui");
      }
    } finally {
      setImporting(false);
    }
  };

  return (
    <CapabilityPage
      title={t("import.title")}
      onBack={guard.request}
      actions={
        <PageHeaderTextButton
          disabled={importing || selectedEntries.length === 0 || overflow > 0}
          onClick={() => void runImport()}
        >
          {importing ? (
            <LoaderCircle size={16} className="animate-spin" aria-label={t("connecting")} />
          ) : selectedEntries.length > 0 ? (
            t("import.submit", { count: selectedEntries.length })
          ) : (
            t("import.submitEmpty")
          )}
        </PageHeaderTextButton>
      }
    >
      <GroupLabel className="flex items-center justify-between">
        <span>{t("import.jsonLabel")}</span>
        <button
          type="button"
          onClick={() => {
            setJsonText(MCP_IMPORT_EXAMPLE_JSON);
            setDeselected({});
          }}
          className="text-accent-text -my-1 -mr-1.5 rounded-lg px-1.5 py-1 font-semibold active:opacity-70"
        >
          {t("import.fillExample")}
        </button>
      </GroupLabel>

      <div className="setting-group">
        <textarea
          aria-label={t("import.jsonLabel")}
          value={jsonText}
          onChange={event => {
            setJsonText(event.currentTarget.value);
            setDeselected({});
          }}
          placeholder={t("import.placeholder")}
          rows={9}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="text-ink-1 placeholder:text-ink-3 text-tau-sm block w-full resize-none bg-transparent px-3.5 py-3 font-mono leading-relaxed outline-none"
        />
      </div>

      {parsed && !parsed.ok ? (
        <div className="mt-3">
          <Banner
            tone="error"
            icon={<CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />}
            title={issueText(parsed.issue, context)}
          />
        </div>
      ) : null}

      {overflow > 0 ? (
        <div className="mt-3">
          <Banner
            tone="error"
            icon={<CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />}
            title={t("import.limitExceeded", { overflow })}
          />
        </div>
      ) : null}

      {parsed?.ok && entries.length > 0 ? (
        <>
          <GroupLabel>
            {t("import.resultSummary", { total: entries.length, valid: validEntries.length })}
          </GroupLabel>
          <GroupCard>
            {entries.map(entry => {
              const skipped = Boolean(entry.issue);
              const checked = !skipped && !deselected[entry.key];
              const headerEntries = Object.entries(entry.headers);
              const badgeTone = skipped
                ? "bg-danger-soft text-danger"
                : entry.overwriteId
                  ? "bg-warn-soft text-warn"
                  : "bg-ok-soft text-ok";
              const badgeText = skipped
                ? t("import.badgeSkipped")
                : entry.overwriteId
                  ? t("import.badgeOverwrite")
                  : t("import.badgeNew");

              return (
                <div
                  key={entry.key}
                  role={skipped ? undefined : "checkbox"}
                  aria-checked={skipped ? undefined : checked}
                  onClick={skipped ? undefined : () => toggleEntry(entry.key)}
                  className={cn(
                    "border-line-1 flex items-start gap-3 border-t px-3.5 py-3 first:border-t-0",
                    skipped ? "opacity-65" : "active:bg-surface-hover cursor-pointer"
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "mt-0.5 grid size-5 shrink-0 place-items-center rounded-[6px]",
                      skipped
                        ? "border-line-1 border bg-transparent"
                        : checked
                          ? "bg-accent text-ink-inverse"
                          : "border-line-2 border bg-transparent"
                    )}
                  >
                    {checked ? <Check size={13} strokeWidth={3} /> : null}
                  </span>

                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          "text-tau-body truncate font-semibold",
                          skipped ? "text-ink-3" : "text-ink-1"
                        )}
                      >
                        {entry.name || t("server.remote")}
                      </span>
                      <span
                        className={cn(
                          "text-tau-micro inline-flex shrink-0 items-center rounded-full px-2 py-0.5 font-semibold whitespace-nowrap",
                          badgeTone
                        )}
                      >
                        {badgeText}
                      </span>
                    </div>

                    {entry.url ? (
                      <div className="text-ink-3 text-tau-sm truncate font-mono">{entry.url}</div>
                    ) : null}

                    {!skipped && headerEntries.length > 0 ? (
                      <div className="space-y-0.5">
                        {headerEntries.slice(0, 3).map(([k, v]) => (
                          <div key={k} className="text-ink-3 text-tau-micro truncate font-mono">
                            {k}: {maskHeaderValue(k, v)}
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {entry.issue ? (
                      <div className="text-danger text-tau-sm leading-snug">
                        {issueText(entry.issue, context)}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </GroupCard>
          <GroupNote>{t("import.securityNote")}</GroupNote>
        </>
      ) : null}

      {guard.sheet}
    </CapabilityPage>
  );
}
