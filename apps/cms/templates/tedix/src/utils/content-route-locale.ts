import { decodeSlug, getI18nConfig } from "emdash";

/** Slugs are a single segment; EmDash uses slashes in locale-prefixed IDs. */
export function contentRouteSlug(raw?: string): string | undefined {
	const slug = decodeSlug(raw);
	if (slug && !slug.includes("/")) return slug;
}

/** Resolve an optional Astro locale segment without treating arbitrary paths as locales. */
export function contentRouteLocale(prefix?: string): string | undefined {
	const config = getI18nConfig();
	const defaultLocale = config?.defaultLocale ?? "en";
	if (!prefix) return defaultLocale;
	if (prefix !== defaultLocale && config?.locales.includes(prefix))
		return prefix;
}
