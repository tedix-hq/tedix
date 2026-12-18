import {
	googleFetch,
	GSC_BASE,
	gscFetch,
	WMT_BASE,
} from "./google-search-console";

function propertyUrl(siteUrl: string): string {
	return `${WMT_BASE}/sites/${encodeURIComponent(siteUrl)}`;
}

export async function removeProperty(siteUrl: string, accessToken: string) {
	const response = await googleFetch(
		propertyUrl(siteUrl),
		{ method: "DELETE", headers: { Authorization: `Bearer ${accessToken}` } },
		"GSC property deletion",
	);
	return { gscRemoved: response.ok, gscStatus: response.status };
}

export async function hasPropertyAccess(siteUrl: string, accessToken: string) {
	const result = (await gscFetch(propertyUrl(siteUrl), accessToken)) as {
		permissionLevel?: string;
	} | null;
	const permission = result?.permissionLevel;
	return permission === "siteOwner" || permission === "siteFullUser";
}

type SearchAnalyticsQuery = {
	startDate: string;
	endDate: string;
	dimensions: ("page" | "query" | "date" | "country" | "device")[];
	rowLimit: number;
	startRow?: number;
};

export async function fetchSearchAnalytics(
	siteUrl: string,
	accessToken: string,
	query: SearchAnalyticsQuery,
) {
	return (await gscFetch(
		`${propertyUrl(siteUrl)}/searchAnalytics/query`,
		accessToken,
		{
			method: "POST",
			body: query,
		},
	)) as {
		rows?: Array<{
			keys?: string[];
			clicks?: number;
			impressions?: number;
			ctr?: number;
			position?: number;
		}>;
		responseAggregationType?: string;
	} | null;
}

function nullableString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

export async function inspectUrl(
	siteUrl: string,
	accessToken: string,
	inspectionUrl: string,
) {
	const result = (await gscFetch(
		`${GSC_BASE}/v1/urlInspection/index:inspect`,
		accessToken,
		{
			method: "POST",
			body: { inspectionUrl, siteUrl },
		},
	)) as {
		inspectionResult?: {
			indexStatusResult?: {
				verdict?: string;
				coverageState?: string;
				lastCrawlTime?: string;
				pageFetchState?: string;
				robotsTxtState?: string;
			};
		};
	} | null;

	const idx = result?.inspectionResult?.indexStatusResult;
	const verdict = nullableString(idx?.verdict);
	return {
		indexed: verdict === "PASS",
		indexabilityVerdict: verdict,
		coverageState: nullableString(idx?.coverageState),
		lastCrawled: nullableString(idx?.lastCrawlTime),
		pageFetchState: nullableString(idx?.pageFetchState),
		robotsTxtState: nullableString(idx?.robotsTxtState),
		raw: (result ?? null) as never,
	};
}

type GoogleSitemap = {
	path?: string;
	lastSubmitted?: string;
	isPending?: boolean;
	isSitemapsIndex?: boolean;
	type?: string;
	lastDownloaded?: string;
	warnings?: string;
	errors?: string;
	contents?: unknown[];
};

export async function fetchSitemaps(siteUrl: string, accessToken: string) {
	return (await gscFetch(`${propertyUrl(siteUrl)}/sitemaps`, accessToken)) as {
		sitemap?: GoogleSitemap[];
	} | null;
}

export function formatSitemap(sitemap: GoogleSitemap) {
	return {
		path: sitemap.path ?? "",
		lastSubmitted: sitemap.lastSubmitted ?? null,
		isPending: sitemap.isPending,
		isSitemapsIndex: sitemap.isSitemapsIndex,
		type: sitemap.type,
		lastDownloaded: sitemap.lastDownloaded ?? null,
		warnings: sitemap.warnings != null ? Number(sitemap.warnings) : undefined,
		errors: sitemap.errors != null ? Number(sitemap.errors) : undefined,
		contents: (sitemap.contents ?? []) as never[],
	};
}

export async function putSitemap(
	siteUrl: string,
	accessToken: string,
	sitemapUrl: string,
) {
	const url = propertyUrl(siteUrl);
	// Register the property first. This is idempotent; the sitemap PUT will
	// surface any access error if registration fails.
	await googleFetch(
		url,
		{ method: "PUT", headers: { Authorization: `Bearer ${accessToken}` } },
		"GSC property registration",
	).catch(() => {});

	await gscFetch(
		`${url}/sitemaps/${encodeURIComponent(sitemapUrl)}`,
		accessToken,
		{
			method: "PUT",
			expectJson: false,
		},
	);
}
