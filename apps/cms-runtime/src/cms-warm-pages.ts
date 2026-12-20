import type { Env } from "./env";
import type { PageCacheRevisions } from "./native-page-cache";
import type { OrgInfo } from "./cms-org-info";
import { cmsQueryDb, freshCmsQueryDb } from "./core-store";
import {
	matchTenantPage,
	pageCacheHit,
	type PageCacheIdentity,
	usesPublicPageQueryAllowlist,
} from "./tenant-page-cache";
import { withCmsRestoreResponsePermit } from "./tenant-restore-fence";
import { publicRestorePermitQueries } from "./public-restore-permits";
import { finishTenantResponse } from "./cms-site-response";

export interface WarmMarketingPage {
	key: string;
	revisions: PageCacheRevisions;
	tenantUrl: string;
	requestHost: string;
	org: OrgInfo;
	identity: Pick<PageCacheIdentity, "siteId" | "slug" | "restoreEpoch">;
}

// The short routing snapshot is usable only while the existing durable
// restore reservation admits a borrower in the same epoch.
export const MARKETING_ROUTE_TTL_MS = 5_000;
const MAX_WARM_MARKETING_PAGES = 256;
const warmMarketingPages = new Map<
	string,
	{
		page: WarmMarketingPage;
		expiresAt: number;
	}
>();
// Emdash's types pull in lib.dom, whose CacheStorage lacks `default`.
export function tenantPageCache(): Cache {
	return (caches as unknown as { default: Cache }).default;
}

export async function serveWarmMarketingPage(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	routeKey: string,
): Promise<Response | undefined> {
	const snapshot = warmMarketingPages.get(routeKey);
	if (!snapshot || snapshot.expiresAt <= Date.now()) return;
	const { page } = snapshot;
	const cached = await matchTenantPage(
		tenantPageCache(),
		new Request(page.key),
		page.revisions,
	);
	if (!cached) return;
	const hit = pageCacheHit(cached, Date.now());
	if (
		!hit.fresh ||
		!hit.response.headers.get("Content-Type")?.startsWith("text/html") ||
		snapshot.expiresAt <= Date.now()
	) {
		void hit.response.body?.cancel();
		return;
	}
	const withDb = freshCmsQueryDb(env);
	const createQueries = () =>
		publicRestorePermitQueries(
			withDb,
			(task) => ctx.waitUntil(task),
			true,
			(error) => ctx.abort(error),
		);
	const permitted = await withCmsRestoreResponsePermit(
		cmsQueryDb(env),
		page.identity,
		() =>
			finishTenantResponse(
				hit.response,
				request,
				env,
				page.org,
				new URL(page.tenantUrl),
				page.requestHost,
				{},
				page.identity.restoreEpoch,
			),
		createQueries(),
		withDb,
		undefined,
		createQueries,
	);
	if (permitted.admitted) return permitted.value;
	void hit.response.body?.cancel();
}

export function rememberWarmMarketingPage(
	routeKey: string,
	page: WarmMarketingPage,
	siteId: string,
	expiresAt: number,
): void {
	if (
		!usesPublicPageQueryAllowlist(page.org.templateSlug) ||
		page.identity.siteId !== siteId ||
		expiresAt <= Date.now() ||
		(warmMarketingPages.get(routeKey)?.expiresAt ?? 0) > expiresAt
	)
		return;
	if (
		warmMarketingPages.size >= MAX_WARM_MARKETING_PAGES &&
		!warmMarketingPages.has(routeKey)
	) {
		const first = warmMarketingPages.keys().next();
		if (!first.done) warmMarketingPages.delete(first.value);
	}
	warmMarketingPages.set(routeKey, { page, expiresAt });
}
