import { appTranslator } from "@/app/i18n/messages";
import { useSettingsStore } from "@/app/settingsStore";
import { UploadPluginError } from "./resource-upload";

export function htmlUploadError(error: unknown) {
  if (!(error instanceof UploadPluginError)) return;
  const { t } = appTranslator;
  const message = !error.pluginId
    ? t("resource.pluginSetup")
    : t(
        /未安装或未启用|上传插件已停用/.test(error.message)
          ? "resource.pluginMissing"
          : "resource.pluginFailed",
        { name: error.pluginId }
      );
  return {
    message,
    action: {
      label: t("resource.settings"),
      onClick: () =>
        useSettingsStore.getState().openSettingsAt({ section: "imageBed", reason: message }),
    },
  };
}
