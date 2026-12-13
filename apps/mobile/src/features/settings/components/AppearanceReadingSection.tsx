import { useState } from "react";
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
import { APP_LANGUAGES, normalizeLanguagePreference } from "@tau/shared/language";
import { getTheme } from "@tau/themes";
import { useThemeStore } from "@tau/themes/react";
import { useAppContext } from "../../../app/AppContext";
import { ActionSheet } from "../../../components/ActionSheet";
import {
  normalizeEditorOpenMode,
  withEditorOpenMode,
  type EditorOpenMode,
} from "../../../hooks/useEditorOpenMode";
import { useNavigator } from "../../../router";
import { useMobileI18n } from "../../../services/i18n-react";
import { themeDisplayName } from "../appearance/i18n";
import { normalizeReadingFontId } from "../readingFont/fonts";
import { readingFontDisplayName } from "../readingFont/i18n";
import { useInstalledReadingFonts } from "../readingFont/queries";
import { useSettingsShellI18n, type SettingsShellKey } from "../shell.i18n";
import { normalizeHighlightStyle } from "./highlightStyle";
import { ListItem, SettingsGroup } from "./OverviewItems";
import {
  IconBookOpen,
  IconCode,
  IconHighlighter,
  IconImage,
  IconLanguages,
  IconMoon,
  IconType,
} from "./ui";

const EDITOR_OPEN_MODES: EditorOpenMode[] = ["read", "edit"];

function findPresetValue(
  options: Array<{ value: string; label: string }>,
  value: string | undefined
): string {
  return options.find(option => option.value === value)?.value ?? options[0].value;
}

export function AppearanceReadingSection(props: {
  imageAppearance?: {
    borderRadius?: ImageBorderRadiusPreset;
    shadow?: ImageShadowPreset | boolean;
  };
}) {
  const { t } = useSettingsShellI18n();
  const themeKey = useThemeStore(state => state.theme);
  const themeName = themeDisplayName(themeKey, getTheme(themeKey)?.name ?? "");
  const appearance = useThemeStore(state => state.appearance);
  const navigator = useNavigator();
  const { syncSettings } = useAppContext();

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
    <div className="page-enter space-y-[18px] pt-1">
      <SettingsGroup title={t("group.displayLanguage")}>
        <LanguageItem />
        <ListItem
          icon={<IconMoon />}
          label={t("theme")}
          value={`${themeName} · ${t(`appearance.${appearance}`)}`}
          onClick={() => navigator.push("settings-theme")}
        />
      </SettingsGroup>

      <SettingsGroup title={t("group.readingLayout")}>
        <ReadingFontItem />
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
      </SettingsGroup>

      <SettingsGroup title={t("group.editor")}>
        <EditorOpenModeItem />
      </SettingsGroup>
    </div>
  );
}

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
