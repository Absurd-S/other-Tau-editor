import { useArticlesI18n } from "../i18n";

export function ArticleMonthLabel({ year, month }: { year: number; month: number }) {
  const { locale } = useArticlesI18n();
  return new Intl.DateTimeFormat(locale, { year: "numeric", month: "long" }).format(
    new Date(year, month - 1, 1)
  );
}
