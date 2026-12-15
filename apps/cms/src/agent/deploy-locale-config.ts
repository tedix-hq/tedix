import type { CmsSandbox } from "../sandbox";
import { getCmsDefaultLocale } from "./storage";

/** Use explicit locale routes instead of Astro's redirect fallback routes. */
export function rewriteTenantLocaleConfig(
	content: string,
	locale: string,
): string {
	const withDefaultLocale = content.replace(
		/^(\t+)defaultLocale:\s*["'][^"']+["']/m,
		`$1defaultLocale: "${locale}"`,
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
	db: D1Database,
	orgSlug: string,
	workspace: string,
): Promise<{ locale: string; patched: boolean }> {
	const locale = (await getCmsDefaultLocale(db, orgSlug)) ?? "en";

	const astroConfigPath = `${workspace}/astro.config.mjs`;
	const readResult = await sandbox.readFile(astroConfigPath);
	const content = readResult.content;

	const patched = rewriteTenantLocaleConfig(content, locale);
	if (patched === content) return { locale, patched: false };
	await sandbox.writeFile(astroConfigPath, patched);
	return { locale, patched: true };
}
