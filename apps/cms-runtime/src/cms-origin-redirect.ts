import type { Env } from "./env";
import type { OrgInfo } from "./cms-org-info";
import { isMarketingHost } from "./marketing-legacy-routing";
import {
	canonicalPublicUrl,
	isOriginRedirectablePath,
	originRobotsResponse,
	shouldRedirectCmsOriginRequest,
} from "./public-proxy";
import { applyEdgeCacheHeaders } from "./edge-cache-headers";
import { withCmsAgentDiscoveryLinks } from "./agent-discovery";

export function cmsOriginRedirectResponse(
	request: Request,
	url: URL,
	env: Env,
	org: OrgInfo,
): Response | null {
	if (request.method === "GET" || request.method === "HEAD") {
		if (shouldRedirectCmsOriginRequest(request, url, env, org)) {
			// authz: public — public tenant-site robots.txt.
			if (url.pathname === "/robots.txt") {
				return applyEdgeCacheHeaders(
					originRobotsResponse(org),
					request.method,
					url.pathname,
				);
			}
			// authz: public — not a route: canonical-origin redirect for public GET/HEAD site pages.
			if (
				isOriginRedirectablePath(url.pathname) ||
				(isMarketingHost(url.hostname, env) &&
					!url.pathname.startsWith("/_") &&
					!url.pathname.startsWith("/api/"))
			) {
				const redirectTarget = canonicalPublicUrl(
					org,
					url.pathname,
					url.search,
				);
				if (redirectTarget) {
					return applyEdgeCacheHeaders(
						withCmsAgentDiscoveryLinks(
							Response.redirect(redirectTarget, 301),
							org,
						),
						request.method,
						url.pathname,
					);
				}
			}
		}
	}

	return null;
}
