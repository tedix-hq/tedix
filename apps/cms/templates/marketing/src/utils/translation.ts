import { getEmDashEntry, getI18nConfig } from "emdash";

/**
 * A page written in one of the site's other languages, or null. EmDash falls
 * back to the default language, which already has its own address, so an
 * untranslated page is not repeated under "/de".
 */
export async function findTranslation(locale: string, slug: string) {
	const i18n = getI18nConfig();
	if (locale === i18n?.defaultLocale || !i18n?.locales.includes(locale))
		return null;
	const result = await getEmDashEntry("pages", slug, { locale });
	const { entry, cacheHint, fallbackLocale } = result;
	return entry && !fallbackLocale ? { entry, cacheHint } : null;
}
