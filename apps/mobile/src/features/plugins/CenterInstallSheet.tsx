import { pluginTranslator, usePluginI18n, pluginError } from "./i18n";
import { useState } from "react";
import { useMobilePluginStatus } from "../../app/plugins/context";
import { comparePluginVersions } from "@tau/plugins/package";
import { describeCenterPermissions } from "@tau/plugins/center";
import { InstallSheet, type InstallSheetState } from "./components/InstallSheet";
import { releasePermissions } from "./components/centerDisplay";
import { installClosedReason, storeTaskPhase } from "./components/storeActions";
import {
  useMobileCenterInstall,
  useMobileCenterResolution,
  useMobileCenterRelease,
} from "./data/center-queries";
const t = pluginTranslator.t;

/** 选版 → 确认 → 下载/校验 → 生效；挂载即打开，由调用方在 onClose 后卸载。下载中关闭面板不影响任务。 */
export function CenterInstallSheet({
  pluginId,
  name,
  installedVersion,
  installedPermissions = [],
  onClose,
}: {
  pluginId: string;
  name: string;
  installedVersion: string | null;
  installedPermissions?: readonly string[];
  onClose: () => void;
}) {
  usePluginI18n();
  const install = useMobileCenterInstall();
  const { config, query } = useMobileCenterResolution(pluginId);
  const task = install.task(pluginId);
  const taskRelease = useMobileCenterRelease(task?.releaseId ?? null);
  const [target, setTarget] = useState<{ releaseId: string; version: string } | null>(null);
  const release = query.data?.release ?? null;
  const [mode] = useState<"install" | "update">(installedVersion ? "update" : "install");
  const session = useMobilePluginStatus();
  const phase = storeTaskPhase(task);
  const taskVersion =
    taskRelease.data?.version ??
    (task && task.releaseId === release?.releaseId ? release.version : undefined);

  let state: InstallSheetState;
  if (phase && phase !== "failed")
    state = {
      kind: "installing",
      phase,
      version: taskVersion,
    };
  else if (task?.status === "error")
    state = {
      kind: "failed",
      version: taskVersion ?? "",
      message: pluginError(task.error),
    };
  else if (target && task?.status === "success" && task.releaseId === target.releaseId)
    state = {
      kind: "done",
      version: target.version,
      pending: session.phase === "safe" || session.phase === "failed",
    };
  else if (config.isError)
    state = { kind: "unavailable", reasons: [], message: String(config.error) };
  else if (config.data && !config.data.host)
    state = { kind: "unavailable", reasons: [], message: t("center.mobileCannotInstall") };
  else if (query.isError)
    state = { kind: "unavailable", reasons: [], message: String(query.error) };
  else if (!query.data) state = { kind: "resolving" };
  else if (!release) state = { kind: "unavailable", reasons: query.data.compatibility.reasons };
  else if (!config.data?.installationEnabled)
    state = { kind: "unavailable", reasons: [], message: installClosedReason() };
  else if (installedVersion && comparePluginVersions(release.version, installedVersion) <= 0)
    state = {
      kind: "unavailable",
      reasons: [],
      message: t("center.noHigher", { version: installedVersion }),
    };
  else
    state = {
      kind: "confirm",
      version: release.version,
      size: release.size,
      permissions: releasePermissions(release),
      newPermissions: installedVersion
        ? describeCenterPermissions(releasePermissions(release), installedPermissions)
            .filter(permission => permission.newlyRequested)
            .map(permission => permission.permission)
        : [],
    };

  const start = () => {
    if (!release) return;
    setTarget({ releaseId: release.releaseId, version: release.version });
    // 原生提交早于会话生效，面板只从共享任务读取完成状态。
    void install.install(pluginId, release.releaseId).catch(() => undefined);
  };

  return (
    <InstallSheet
      open
      mode={mode}
      name={name}
      state={state}
      onConfirm={start}
      onCancelInstall={() => void install.cancel(pluginId).catch(() => undefined)}
      onClose={onClose}
    />
  );
}
