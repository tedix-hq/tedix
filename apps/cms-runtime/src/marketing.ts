import { cmsDb } from "./core-store";
import { runtimePermitOwnerId } from "./runtime-permit-owner";
import { getSiteRoutingPolicy } from "@tedix/db/queries/site-routing";
import { MANAGED_PLATFORM_ORIGINS } from "@tedix/worker-kit/platform-hosts";

import { marketingCatalogResponse } from "./marketing-catalog";
import {
	isMarketingContactPath,
	marketingContactResponse,
} from "./marketing-contact";
import type { MarketingEnv } from "./marketing-env";
import {
	isMarketingHost,
	legacyMarketingResponse,
} from "./marketing-legacy-routing";
import { serveCliDownload } from "./marketing-downloads";
import { marketingReleasePage } from "./marketing-release-pages";

/** RFC 9116. Renew `Expires` before it lapses. */
const SECURITY_TXT = `Contact: mailto:security@tedix.dev
Contact: https://github.com/tedix-hq/tedix/security/advisories/new
Expires: 2027-09-25T00:00:00.000Z
Preferred-Languages: en, de
Policy: https://github.com/tedix-hq/tedix/blob/main/SECURITY.md
`;

/** Public website adapters only. Never forward arbitrary RPC paths or caller auth. */
export async function marketingResponse(
	request: Request,
	env: MarketingEnv,
): Promise<Response | null> {
	const url = new URL(request.url);
	const download = await serveCliDownload(
		request,
		env.CLI_RELEASES,
		env.CLI_DOWNLOAD_HOST,
	);
	if (download) return download;
	if (url.hostname === "tedix.dev") {
		const releasePage = await marketingReleasePage(request, env.CLI_RELEASES);
		if (releasePage) return releasePage;
	}
	const db = cmsDb(env);
	const routing = await getSiteRoutingPolicy(db);
	const legacyResponse = await legacyMarketingResponse(
		request,
		url,
		env,
		routing,
	);
	if (legacyResponse) return legacyResponse;
	const path = url.pathname.replace(/\/+$/, "") || "/";
	const isMarketingTenantOrigin =
		Boolean(env.MARKETING_SITE_SLUG) &&
		url.hostname === `${env.MARKETING_SITE_SLUG}.cms.tedix.dev`;
	const isTenantAdapterPath =
		isMarketingContactPath(url.pathname) ||
		((request.method === "GET" || request.method === "HEAD") &&
			(path === "/health" || path.startsWith("/api/catalog/")));
	if (
		!isMarketingHost(url.hostname, env) &&
		!(isMarketingTenantOrigin && isTenantAdapterPath)
	)
		return null;
	if (isMarketingContactPath(url.pathname))
		return marketingContactResponse(request, env);
	if (request.method !== "GET" && request.method !== "HEAD") return null;
	const redirect = (target: string, status = 301) => {
		const dest = new URL(target, url);
		dest.search = url.search;
		return new Response(null, {
			status,
			headers: { Location: dest.toString(), "Cache-Control": "no-store" },
		});
	};
	if (path === "/.well-known/security.txt") {
		return new Response(SECURITY_TXT, {
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "public, max-age=86400",
			},
		});
	}
	if (url.pathname === "/health" || url.pathname === "/tedixpay-demo") {
		const target = new URL(`${url.pathname}/`, url);
		const publicHost = request.headers.get("X-Tedix-Public-Host");
		if (
			isMarketingTenantOrigin &&
			publicHost &&
			isMarketingHost(publicHost, env)
		)
			target.host = publicHost;
		return redirect(target.href, 308);
	}
	if (path === "/health")
		return Response.json({
			status: "ok",
			deployedSha: String(env.GIT_SHA || "unknown"),
			runtimePermitOwnerId: runtimePermitOwnerId(),
		});
	if (path === "/waitlist") return redirect(MANAGED_PLATFORM_ORIGINS.os, 308);
	if (path === "/tedixpay-demo") return redirect("/tedixpay/");
	if (path === "/eurolabs") return redirect("/EuroLabs/");
	if (path === "/install")
		return redirect(`https://${env.CLI_DOWNLOAD_HOST}/install.sh`, 302);
	// Posts are served at /blog/{slug}; /posts is the collection's former path.
	// The Markdown mirrors (/posts/{slug}.md) stay where the template serves them.
	if (path === "/posts" || url.pathname === "/blog")
		return redirect("https://tedix.dev/blog/");
	if (path.startsWith("/posts/") && !path.endsWith(".md"))
		return redirect("/blog/" + path.slice("/posts/".length));
	// The marketing template, sitemap, and article canonicals use slashless URLs.
	// Redirect before Worker Loader so alias hosts also reach tedix.dev in one hop.
	if (/^\/blog\/[^/]+\/$/.test(url.pathname))
		return redirect(`https://tedix.dev${path}`);
	if (path === "/docs" || path.startsWith("/docs/"))
		return redirect(MANAGED_PLATFORM_ORIGINS.docs + (path.slice(5) || "/"));
	if (!path.startsWith("/api/catalog/")) return null;
	return marketingCatalogResponse(request, url, path, env, db);
}
