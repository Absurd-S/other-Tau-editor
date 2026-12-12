import { themeDisplayName } from "../appearance/i18n";
import { readingFontDisplayName } from "../readingFont/i18n";
import { useSettingsShellI18n, type SettingsShellKey } from "../shell.i18n";
import { databaseDisplayName } from "../../../services/database-name";
import { useMobileI18n } from "../../../services/i18n-react";
import { APP_LANGUAGES, normalizeLanguagePreference } from "@tau/shared/language";
// 我的页根视图（v2 模板）：行内直显关键值，数据域入口收敛为两个独立页面——
// 数据库同步（同步中心：状态 + 服务 + 数据库切换）/ 资源与存储（资源同步 + 存储目标）。
// 外观（主题 / 图片渲染 / 代码块 / 背景高亮 / 正文字体 overlay 路由页）/ 编辑器（打开文档时）/ 关于与更新（版本、新版本提示）。

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  type ImageBorderRadiusPreset,
  type ImageShadowPreset,
} from "@tau/editor/extensions/media/types";
import {
  IMAGE_BORDER_RADIUS_OPTIONS,
  IMAGE_SHADOW_OPTIONS,
  normalizeImageShadowPreset,
} from "@tau/editor/extensions/media/appearance";
import { resolveCodeBlockDisplayDefaults } from "@tau/editor/extensions/code-block/types";
import {
  IconAudioLines,
  IconBell,
  IconBookOpen,
  IconCircleHelp,
  IconCloud,
  IconCode,
  IconFolder,
  IconGlobe,
  IconHighlighter,
  IconImage,
  IconLanguages,
  IconMessageSquare,
  IconMic,
  IconMoon,
  IconType,
  IconUsers,
} from "./ui";
import { useAppVersion } from "../about/useAppVersion";
import { useAppUpdate, useAutoUpdateCheck } from "../about/appUpdate";
import { LOCAL_UPLOAD_ID, useUploadProviders } from "../upload/providers";
import { useSpeechInputProviders } from "../speech/providers";
import { getTheme } from "@tau/themes";
import { useThemeStore } from "@tau/themes/react";
import { useNavigator } from "../../../router";
import * as tauri from "../../../services/tauri";
import { useAppContext } from "../../../app/AppContext";
import { ActionSheet } from "../../../components/ActionSheet";
import {
  normalizeEditorOpenMode,
  withEditorOpenMode,
  type EditorOpenMode,
} from "../../../hooks/useEditorOpenMode";
import { normalizeReadingFontId } from "../readingFont/fonts";
import { normalizeHighlightStyle } from "./highlightStyle";
import { useInstalledReadingFonts } from "../readingFont/queries";
import type { SettingModule } from "./types";
import { MOBILE_AI_ENABLED } from "../../../config/aiFeature";
import { feedbackText } from "../feedback/i18n";
import { useFeedbackUnread } from "../feedback/inboxStore";
import { publicShareKeys, usePublicShareLibraryScope } from "../../contentExport/publicShare";
import { usePublicShareManageI18n } from "../../publicShareManage/i18n";

import { SettingsGroup, ListItem } from "./OverviewItems";

import AiOverviewGroup from "@/features/settings/components/overview.ai";

export const APPEARANCE_LABELS = { light: "浅色", dark: "深色", system: "跟随系统" } as const;

const EDITOR_OPEN_MODES: EditorOpenMode[] = ["read", "edit"];

function formatBytes(bytes: number, locale: string): string {
  const number = (value: number, digits: number) =>
    value.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (bytes <= 0) return "0 MB";
  const mb = bytes / 1024 / 1024;
  if (mb >= 1024) return `${number(mb / 1024, 2)} GB`;
  if (mb >= 1) return `${number(mb, 1)} MB`;
  return `${number(Math.max(1, Math.round(bytes / 1024)), 0)} KB`;
}

type OverviewSectionProps = {
  activeResource: string;
  activeDatabase?: string;
  imageAppearance?: {
    borderRadius?: ImageBorderRadiusPreset;
    shadow?: ImageShadowPreset | boolean;
  };
  onOpenModule: (module: Exclude<SettingModule, null>) => void;
};

function findPresetValue(
  options: Array<{ value: string; label: string }>,
  value: string | undefined
): string {
  return options.find(option => option.value === value)?.value ?? options[0].value;
}

export function OverviewSection(props: OverviewSectionProps) {
  const { t, locale } = useSettingsShellI18n();
  const themeKey = useThemeStore(state => state.theme);
  const themeName = themeDisplayName(themeKey, getTheme(themeKey)?.name ?? "");
  const appearance = useThemeStore(state => state.appearance);
  const navigator = useNavigator();
  const providers = useUploadProviders();
  const { syncSettings } = useAppContext();
  const feedbackUnread = useFeedbackUnread();

  // 数据库文件大小（主库 + WAL/SHM）
  const dbSizeQuery = useQuery({
    queryKey: ["settings", "db-size", props.activeDatabase],
    queryFn: () => tauri.getActiveDatabaseSize(),
    staleTime: 30_000,
  });

  const uploadTargetName =
    props.activeResource === LOCAL_UPLOAD_ID
      ? t("localPhone")
      : (providers.find(item => item.id === syncSettings.safeSetting?.imageBed.plugin?.id)?.name ??
        props.activeResource);
  const ttsUsage = syncSettings.safeSetting?.ttsUsageSettings?.default;
  const ttsAccountName = syncSettings.safeSetting?.ttsProviders?.find(
    account => account.id === ttsUsage?.providerId
  )?.name;
  const speechProviders = useSpeechInputProviders();
  const speech = syncSettings.safeSetting?.speechInput;
  const speechInputName =
    speech?.active === "plugin"
      ? (speechProviders.find(item => item.id === speech.plugin.id)?.name ?? t("pluginDisabled"))
      : t("notSelected");
  // 桌面端旧设置 shadow 为布尔（true 视作中阴影），展示前归一为 preset
  const radius = findPresetValue(IMAGE_BORDER_RADIUS_OPTIONS, props.imageAppearance?.borderRadius);
  const shadow = findPresetValue(
    IMAGE_SHADOW_OPTIONS,
    normalizeImageShadowPreset(props.imageAppearance?.shadow)
  );
  const imageAppearanceValue = `${t(`image.radius.${radius}` as SettingsShellKey)} · ${t(`image.shadow.${shadow}` as SettingsShellKey)}`;
  const codeBlockDisplay = resolveCodeBlockDisplayDefaults(
    syncSettings.safeSetting?.appearance?.codeBlock
  );
  const codeBlockAppearanceValue = `${t(`codeBlock.fontSize.${codeBlockDisplay.fontSize}`)} · ${t(codeBlockDisplay.wrap ? "codeBlock.wrap.on" : "codeBlock.wrap.off")} · ${t(codeBlockDisplay.lineNumbers ? "codeBlock.lineNumbers.on" : "codeBlock.lineNumbers.off")}`;

  return (
    <div className="space-y-4">
      <SettingsGroup title={t("group.data")}>
        <ListItem
          icon={<IconCloud />}
          label={t("module.database")}
          value={
            dbSizeQuery.data != null
              ? `${databaseDisplayName(props.activeDatabase) || t("local")} · ${formatBytes(dbSizeQuery.data, locale)}`
              : databaseDisplayName(props.activeDatabase)
          }
          onClick={() => props.onOpenModule("database")}
        />
        <ListItem
          icon={<IconFolder />}
          label={t("module.resource")}
          value={uploadTargetName}
          onClick={() => props.onOpenModule("resource")}
        />
      </SettingsGroup>

      <SettingsGroup title={t("group.collaboration")}>
        <ListItem
          icon={<IconUsers />}
          label={t("module.collaboration")}
          onClick={() => props.onOpenModule("collaboration")}
        />
        <PublicShareOverviewItem onOpen={() => props.onOpenModule("public-share")} />
      </SettingsGroup>

      {MOBILE_AI_ENABLED && <AiOverviewGroup onOpenModule={props.onOpenModule} />}

      <SettingsGroup title={t("group.voice")}>
        {MOBILE_AI_ENABLED && (
          <ListItem
            icon={<IconAudioLines />}
            label={t("module.voice")}
            value={ttsAccountName ?? t("notConfigured")}
            onClick={() => props.onOpenModule("voice")}
          />
        )}
        <ListItem
          icon={<IconMic />}
          label={t("module.speech-input")}
          value={speechInputName}
          onClick={() => props.onOpenModule("speech-input")}
        />
      </SettingsGroup>

      <SettingsGroup title={t("group.reminders")}>
        <ListItem
          icon={<IconBell />}
          label={t("module.notifications")}
          onClick={() => props.onOpenModule("notifications")}
        />
      </SettingsGroup>

      <SettingsGroup title={t("group.appearance")}>
        <LanguageItem />
        <ListItem
          icon={<IconMoon />}
          label={t("theme")}
          value={`${themeName} · ${t(`appearance.${appearance}`)}`}
          onClick={() => navigator.push("settings-theme")}
        />
        <ListItem
          icon={<IconImage />}
          label={t("imageAppearance")}
          value={imageAppearanceValue}
          onClick={() => navigator.push("settings-image-appearance")}
        />
        <ListItem
          icon={<IconCode />}
          label={t("codeBlockAppearance")}
          value={codeBlockAppearanceValue}
          onClick={() => navigator.push("settings-code-block-appearance")}
        />
        <HighlightStyleItem />
        <ReadingFontItem />
      </SettingsGroup>

      <SettingsGroup title={t("group.editor")}>
        <EditorOpenModeItem />
      </SettingsGroup>

      <SettingsGroup title={t("group.about")}>
        <ListItem
          icon={<IconMessageSquare />}
          label={t("module.feedback")}
          badge={
            feedbackUnread > 0 ? (
              <span
                className="bg-accent text-ink-inverse flex items-center rounded-full px-2 py-0.5 text-[11.5px] font-semibold tabular-nums"
                aria-label={feedbackText("inbox.unreadCount", { count: feedbackUnread })}
              >
                {feedbackUnread.toLocaleString(locale)}
              </span>
            ) : undefined
          }
          onClick={() => props.onOpenModule("feedback")}
        />
        <AboutUpdateItem onOpen={() => props.onOpenModule("about")} />
      </SettingsGroup>
    </div>
  );
}

function PublicShareOverviewItem(props: { onOpen: () => void }) {
  const { t } = useSettingsShellI18n();
  const { t: psT } = usePublicShareManageI18n();
  const scope = usePublicShareLibraryScope();
  const query = useQuery({
    queryKey: publicShareKeys.overview(scope.database, scope.version),
    enabled: Boolean(scope.database && !scope.active),
    staleTime: 0,
    retry: false,
    networkMode: "always",
    refetchInterval: query => (query.state.data?.spaceId ? 30_000 : false),
    queryFn: () => tauri.publicShareOverview({ refresh: false }),
  });
  const overview = !query.isError && query.data?.status === "ready" ? query.data : undefined;
  const pendingCount =
    overview?.pendingPairings.filter(item => item.expiresAt > Date.now()).length ?? 0;
  const liveCount =
    overview?.shares.filter(
      item => item.authorState === "active" && item.moderation.state === "allowed"
    ).length ?? 0;

  return (
    <ListItem
      icon={<IconGlobe />}
      label={t("module.public-share")}
      value={
        pendingCount > 0
          ? undefined
          : overview?.spaceId
            ? psT("entry.publicCount", { count: liveCount })
            : undefined
      }
      badge={
        pendingCount > 0 ? (
          <span className="bg-warn-soft text-warn rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums">
            {psT("entry.pendingPairing", { count: pendingCount })}
          </span>
        ) : undefined
      }
      onClick={props.onOpen}
    />
  );
}

/** 「背景高亮」：行尾显示当前笔触，未设置为平涂 */
function HighlightStyleItem() {
  const { t } = useSettingsShellI18n();
  const app = useAppContext();
  const navigator = useNavigator();
  const style = normalizeHighlightStyle(app.syncSettings.safeSetting?.appearance?.highlight?.style);
  return (
    <ListItem
      icon={<IconHighlighter />}
      label={t("highlight")}
      value={t(`highlight.${style}`)}
      onClick={() => navigator.push("settings-highlight-style")}
    />
  );
}

/** 「正文字体」：行尾显示所选字体；所选字体未下载（被清理）时提示需重新下载 */
export function ReadingFontItem() {
  const { t } = useSettingsShellI18n();
  const app = useAppContext();
  const navigator = useNavigator();
  const id = normalizeReadingFontId(app.syncSettings.safeSetting?.appearance?.readingFont);
  const installed = useInstalledReadingFonts().data;
  const missing =
    id !== "system" && installed !== undefined && !installed.some(font => font.id === id);
  return (
    <ListItem
      icon={<IconType />}
      label={t("font")}
      value={
        missing
          ? t("font.downloadAgain")
          : id === "system"
            ? t("font.system")
            : readingFontDisplayName(id)
      }
      onClick={() => navigator.push("settings-reading-font")}
    />
  );
}

/** 「打开文档时」：已有文档默认阅读态或直接编辑，点选即时写入 editor.openMode 并落盘 */
export function EditorOpenModeItem() {
  const { t } = useSettingsShellI18n();
  const app = useAppContext();
  const [open, setOpen] = useState(false);
  const value = normalizeEditorOpenMode(app.syncSettings.safeSetting?.editor?.openMode);
  return (
    <>
      <ListItem
        icon={<IconBookOpen />}
        label={t("openMode")}
        value={t(`openMode.${value}`)}
        onClick={() => setOpen(true)}
      />
      <ActionSheet
        open={open}
        title={t("openMode")}
        items={EDITOR_OPEN_MODES.map(mode => ({
          key: mode,
          label: t(`openMode.option.${mode}`),
          selected: mode === value,
          onClick: () =>
            app.syncSettings.updateSetting(prev => withEditorOpenMode(prev, mode), {
              persist: true,
            }),
        }))}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

/** 「关于与更新」：进入「我的」即按需检查更新（仅 Android），有新版本时行尾换成提示 */
export function AboutUpdateItem(props: { onOpen: () => void }) {
  const { t } = useSettingsShellI18n();
  const appVersion = useAppVersion();
  const latestVersion = useAppUpdate(state =>
    state.check?.available ? state.check.latest.version : null
  );
  useAutoUpdateCheck();
  return (
    <ListItem
      icon={<IconCircleHelp />}
      label={t("module.about")}
      value={latestVersion ? undefined : (appVersion ?? "")}
      badge={latestVersion ? <UpdateBadge version={latestVersion} /> : undefined}
      onClick={props.onOpen}
    />
  );
}

/** 「关于与更新」行尾的新版本提示：红点 + 版本号 */
function UpdateBadge({ version }: { version: string }) {
  const { t } = useSettingsShellI18n();
  return (
    <span
      className="bg-danger-soft text-danger flex items-center gap-1.5 rounded-full py-0.5 pr-2 pl-1.5 text-[11.5px] font-semibold tabular-nums"
      aria-label={t("update.available", { version })}
    >
      <span className="bg-danger h-1.5 w-1.5 rounded-full" aria-hidden="true" />
      {t("update.badge", { version })}
    </span>
  );
}

function LanguageItem() {
  const { syncSettings } = useAppContext();
  const { t, locale } = useMobileI18n();
  const [open, setOpen] = useState(false);
  const value = normalizeLanguagePreference(syncSettings.safeSetting?.language);
  const resolvedLabel = APP_LANGUAGES.find(item => item.locale === locale)?.label ?? locale;
  const displayValue =
    value === "system"
      ? t("language.systemValue", { language: resolvedLabel })
      : (APP_LANGUAGES.find(item => item.locale === value)?.label ?? resolvedLabel);
  const options = [
    {
      value: "system",
      label: t("system"),
      desc: t("language.systemDesc", { language: resolvedLabel }),
    },
    ...APP_LANGUAGES.map(item => ({
      value: item.locale,
      label: item.label,
      desc: item.locale === locale ? undefined : t(`language.name.${item.locale}`),
    })),
  ];
  return (
    <>
      <ListItem
        icon={<IconLanguages />}
        label={t("language")}
        value={displayValue}
        onClick={() => setOpen(true)}
      />
      <ActionSheet
        open={open}
        title={t("language")}
        subtitle={t("language.subtitle")}
        items={options.map(option => ({
          key: option.value,
          label: option.label,
          desc: option.desc,
          selected: option.value === value,
          onClick: () =>
            syncSettings.updateSetting(
              previous => ({ ...previous, language: normalizeLanguagePreference(option.value) }),
              { persist: true }
            ),
        }))}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
