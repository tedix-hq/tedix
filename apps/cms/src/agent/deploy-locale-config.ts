import type { CmsDatabase } from "@tedix/db/queries/cms-control-plane/client";
import type { CmsSandbox } from "../sandbox";
import { getCmsDefaultLocale } from "./storage";

const LOCALE_TAG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** Site config is tenant-editable; only a plain locale tag may reach build source. */
export function safeCmsLocale(locale: string | null | undefined): string {
	return locale && LOCALE_TAG.test(locale) ? locale : "en";
}

/** Use explicit locale routes instead of Astro's redirect fallback routes. */
export function rewriteTenantLocaleConfig(
	content: string,
	locale: string,
): string {
	const literal = JSON.stringify(safeCmsLocale(locale));
	const withDefaultLocale = content.replace(
		/^([ \t]*(?:i18n: *\{ *\.\.\.platform\.i18n, *)?defaultLocale: *)["'][^"']+["']/m,
		(_match, prefix: string) => `${prefix}${literal}`,
	);
	return withDefaultLocale.replace(/fallback:\s*\{[^}]*\}/, "fallback: {}");
}

/**
 * patchLocaleConfig — rewrites astro.config.mjs in the sandbox to use the
 * org's actual default locale before every build.
 *
 * The template snapshot ships with `defaultLocale: "en"`. Each build uses
 * the organization's default locale and clears Astro's redirect fallback.
 * Explicit locale routes serve translated content; generated fallback routes
 * redirect to the default locale and mask those routes.
 */
export async function patchLocaleConfig(
	sandbox: CmsSandbox,
	db: CmsDatabase,
	orgSlug: string,
	workspace: string,
): Promise<{ locale: string; patched: boolean }> {
	const locale = safeCmsLocale(await getCmsDefaultLocale(db, orgSlug));

	const astroConfigPath = `${workspace}/astro.config.mjs`;
	const readResult = await sandbox.readFile(astroConfigPath);
	const content = readResult.content;

	const patched = rewriteTenantLocaleConfig(content, locale);
	if (patched === content) return { locale, patched: false };
	await sandbox.writeFile(astroConfigPath, patched);
	return { locale, patched: true };
}
