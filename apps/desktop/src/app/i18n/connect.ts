import { resolveAppLocale } from "@tau/shared/language";
import dayjs from "dayjs";
import "dayjs/locale/zh-tw";
import useSettingStore from "@/stores/useSettingStore";
import { desktopLocaleSource, LOCALE_STORAGE_KEY } from "./runtime";

const DATE_LOCALES: Readonly<Record<string, string>> = {
  "zh-CN": "zh-cn",
  "zh-TW": "zh-tw",
  "en-US": "en",
};

function hasCachedLocale(): boolean {
  try {
    return Boolean(localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return false;
  }
}

export function connectDesktopI18n() {
  const update = () => {
    const state = useSettingStore.getState();
    // 设置尚未从后端同步完成时，保留首帧恢复的本地语言缓存，避免闪回默认语言
    if (!state.inited && hasCachedLocale()) return;
    const locale = resolveAppLocale(state.setting.language, navigator.language);
    desktopLocaleSource.setLocale(locale);
    document.documentElement.lang = locale;
    dayjs.locale(DATE_LOCALES[locale] ?? "zh-cn");
    if (state.inited) {
      try {
        localStorage.setItem(LOCALE_STORAGE_KEY, locale);
      } catch {
        /* 忽略受限存储 */
      }
    }
  };
  const unsubscribe = useSettingStore.subscribe(update);
  window.addEventListener("languagechange", update);
  update();
  return () => {
    unsubscribe();
    window.removeEventListener("languagechange", update);
  };
}
