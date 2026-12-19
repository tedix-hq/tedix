import {
	getCmsSiteByActiveWwwAlias,
	getCmsSiteByHostname,
} from "@tedix/db/queries/cms-sites/records";
import {
	platformDomainForEnvironment,
	resolveSurfaceTenant,
} from "@tedix/tenant-directory";
import { cmsDb } from "./core-store";
import type { Env } from "./env";
import { isMarketingHost } from "./marketing-legacy-routing";

/** Grammar, environment domains, and slug rules come from tenant-directory. */
export function extractSlug(
	hostname: string,
	environment: string,
): string | null {
	const resolved = resolveSurfaceTenant(hostname, {
		platformDomain: platformDomainForEnvironment(environment),
		expectedSurface: "cms",
	});
	return resolved.kind === "tenant" ? resolved.slug : null;
}

export async function resolveSlug(
	env: Env,
	hostname: string,
): Promise<{ slug: string; customDomain: boolean } | null> {
	if (env.MARKETING_SITE_SLUG && isMarketingHost(hostname, env))
		return { slug: env.MARKETING_SITE_SLUG, customDomain: false };
	const slug = extractSlug(hostname, env.ENVIRONMENT);
	if (slug) return { slug, customDomain: false };

	// Every custom-domain request reads the active mapping. A cached hit could
	// continue serving a removed hostname, or serve the previous tenant after a
	// domain transfer.
	const db = cmsDb(env);
	const site = await getCmsSiteByHostname(db, hostname);
	return site ? { slug: site.slug, customDomain: true } : null;
}

/** A companion hostname redirects public pages only; editor and service paths
 * must never gain tenant routing authority from the alias. */
export function isWwwCompanionPublicPath(pathname: string): boolean {
	let path: string;
	try {
		path = decodeURIComponent(pathname).toLowerCase();
	} catch {
		return false;
	}
	if (path.startsWith("/_")) return false;
	return ![
		"/.well-known",
		"/admin",
		"/api",
		"/auth",
		"/callback",
		"/login",
		"/logout",
		"/mcp",
		"/oauth",
		"/session",
		"/signin",
		"/signup",
	].some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export async function wwwCompanionRedirect(
	request: Request,
	url: URL,
	env: Env,
	knownSite?: Awaited<ReturnType<typeof getCmsSiteByActiveWwwAlias>>,
): Promise<Response | null> {
	if (
		(request.method !== "GET" && request.method !== "HEAD") ||
		!url.hostname.startsWith("www.") ||
		!isWwwCompanionPublicPath(url.pathname)
	)
		return null;
	// The query checks the active companion, site, and canonical apex in D1 on
	// every request. A removed or transferred alias must stop redirecting now.
	const site =
		knownSite === undefined
			? await getCmsSiteByActiveWwwAlias(cmsDb(env), url.hostname)
			: knownSite;
	if (!site?.customDomain) return null;
	const target = new URL(`https://${site.customDomain}`);
	target.pathname = url.pathname;
	target.search = url.search;
	return Response.redirect(target, 301);
}

export function effectiveRequestHost(
	request: Request,
	fallbackHost: string,
): string {
	const tedixPublicHost = request.headers.get("X-Tedix-Public-Host");
	if (tedixPublicHost)
		return tedixPublicHost.split(",")[0]?.trim() || fallbackHost;

	return (
		request.headers.get("X-Forwarded-Host")?.split(",")[0]?.trim() ||
		request.headers.get("X-Original-Host")?.split(",")[0]?.trim() ||
		fallbackHost
	);
}
