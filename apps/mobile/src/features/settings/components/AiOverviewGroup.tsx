import { useSettingsShellI18n } from "../shell.i18n";
import { useAppContext } from "../../../app/AppContext";
import { useNavigator } from "../../../router";
import { findAssignedModel, modelLabel } from "../../../services/ai-settings";
import { useSkillCatalog, useToolSources } from "../../aiCapabilities/data";
import { useSourceEnabled } from "../../aiCapabilities/sources";
import { skillModeOf, useLibraryPreferences } from "../../../services/aiChat/capabilityPreferences";
import { IconImage, IconPlug, IconSparkles, IconWandSparkles } from "./ui";
import { SettingsGroup, ListItem } from "./OverviewItems";
import type { SettingModule } from "./types";

export default function AiOverviewGroup(props: {
  onOpenModule: (module: Exclude<SettingModule, null>) => void;
}) {
  const { t } = useSettingsShellI18n();
  const { syncSettings } = useAppContext();
  return (
    <SettingsGroup title={t("group.ai")}>
      <AiModelsItem onOpen={() => props.onOpenModule("ai-models")} />
      <ListItem
        icon={<IconImage />}
        label={t("module.image-generation")}
        value={
          syncSettings.safeSetting?.imageGeneration?.providers.find(
            account => account.id === syncSettings.safeSetting?.imageGeneration?.currentProviderId
          )?.name ?? t("notConfigured")
        }
        onClick={() => props.onOpenModule("image-generation")}
      />
      <SkillsItem />
      <McpItem />
    </SettingsGroup>
  );
}

/** 「Skill」：行尾显示可用（未停用）的数量 */
function SkillsItem() {
  const { t, locale } = useSettingsShellI18n();
  const navigator = useNavigator();
  const { databaseName, items, query } = useSkillCatalog();
  const preferences = useLibraryPreferences(databaseName);
  const available = items.filter(item => skillModeOf(preferences, item.skill) !== "off").length;
  return (
    <ListItem
      icon={<IconWandSparkles />}
      label="Skill"
      value={query.isSuccess ? t("count", { amount: available.toLocaleString(locale) }) : undefined}
      onClick={() => navigator.push("aiSkills", {})}
    />
  );
}

/** 「MCP 服务器」：正常显示来源数，有连接失败时换成红色提示 */
function McpItem() {
  const { t, locale } = useSettingsShellI18n();
  const navigator = useNavigator();
  const { databaseName, all } = useToolSources({ passive: true });
  const { isEnabled } = useSourceEnabled(databaseName);
  const failed = all.filter(source => isEnabled(source) && source.status === "error").length;
  const enabled = all.filter(source => isEnabled(source) && source.status !== "unavailable").length;
  return (
    <ListItem
      icon={<IconPlug />}
      label={t("mcp")}
      value={
        failed
          ? t("mcp.failed", { count: failed, amount: failed.toLocaleString(locale) })
          : t("count", { amount: enabled.toLocaleString(locale) })
      }
      valueTone={failed ? "danger" : "muted"}
      onClick={() => navigator.push("aiMcp", {})}
    />
  );
}

/** 「AI 模型」：行尾显示对话所用模型，未分配时提示去设置 */
function AiModelsItem(props: { onOpen: () => void }) {
  const { t } = useSettingsShellI18n();
  const setting = useAppContext().syncSettings.safeSetting;
  const chat = findAssignedModel(setting, "chat");
  const value = chat
    ? modelLabel(chat.model)
    : setting?.llmProviders?.length
      ? t("notAssigned")
      : t("notConfigured");
  return (
    <ListItem
      icon={<IconSparkles />}
      label={t("module.ai-models")}
      value={value}
      onClick={props.onOpen}
    />
  );
}
