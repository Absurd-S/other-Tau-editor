import { createI18nRuntime, createLocaleStore } from "@tau/i18n";
import { APP_LANGUAGES } from "@tau/shared/language";

export const LOCALE_STORAGE_KEY = "tau-locale";

function readCachedLocale(): string {
  try {
    const cached = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (cached && APP_LANGUAGES.some(item => item.locale === cached)) {
      return cached;
    }
  } catch {
    /* 存储受限时回落默认语言 */
  }
  return "zh-CN";
}

export const desktopLocaleSource = createLocaleStore(readCachedLocale());
export const desktopI18n = createI18nRuntime({ localeSource: desktopLocaleSource });
