import type { QueryClient } from "@tanstack/react-query";
import { notFound } from "@tanstack/react-router";
import {
	appAdaptersListQueryOptions,
	appAnalyticsRange,
	appAnalyticsSummaryQueryOptions,
	appDetailQueryOptions,
	appFreshnessQueryOptions,
	appGatewayMembershipQueryOptions,
	appMetricsQueryOptions,
	appRecentExecutionsQueryOptions,
	appSecretsListQueryOptions,
	appTimeSeriesQueryOptions,
	appToolBreakdownQueryOptions,
	appToolsListQueryOptions,
	contentSourcesQueryOptions,
	tediAppAssignmentsByAppQueryOptions,
} from "@/lib/query-options/apps";
import {
	tediRosterQueryOptions,
	TEDI_ROSTER_LIMIT,
} from "@/lib/query-options/tedis";
import { requireUuidRouteParam } from "@/lib/route-params";

/*
 * /apps/$appId loaders.
 *
 * The layout loader is the one awaited-and-throwing read: a malformed id or a
 * missing app is a `notFound()`, and every tab renders inside that identity.
 * Each tab's loader is catch-tolerant warm-up for its own reads — the tab
 * loaders run in parallel with the layout loader, so they must not assume the
 * app read already settled.
 */

export async function prefetchAppDetailRoute(
	queryClient: QueryClient,
	appId: string,
) {
	const validatedAppId = requireUuidRouteParam(appId);
	const detail = await queryClient.ensureQueryData(
		appDetailQueryOptions(validatedAppId),
	);
	if (!detail?.app) throw notFound();
	return { appId: validatedAppId };
}

export async function prefetchAppOverviewRoute(
	queryClient: QueryClient,
	appId: string,
) {
	await Promise.allSettled([
		queryClient.ensureQueryData(appDetailQueryOptions(appId)),
		queryClient.ensureQueryData(appAdaptersListQueryOptions(appId)),
		queryClient.ensureQueryData(contentSourcesQueryOptions(appId)),
		queryClient.ensureQueryData(
			appMetricsQueryOptions(appId, appAnalyticsRange()),
		),
		// Decides whether the overview renders the gateway page.
		queryClient.ensureQueryData(appGatewayMembershipQueryOptions(appId)),
	]);
}

export async function prefetchAppAnalyticsRoute(
	queryClient: QueryClient,
	appId: string,
) {
	const range = appAnalyticsRange();
	await Promise.allSettled([
		queryClient.ensureQueryData(appMetricsQueryOptions(appId, range)),
		queryClient.ensureQueryData(appAnalyticsSummaryQueryOptions(appId, range)),
		queryClient.ensureQueryData(appToolBreakdownQueryOptions(appId, range)),
		queryClient.ensureQueryData(appTimeSeriesQueryOptions(appId, range)),
		queryClient.ensureQueryData(appRecentExecutionsQueryOptions(appId, range)),
		queryClient.ensureQueryData(appFreshnessQueryOptions(appId)),
	]);
}

export async function prefetchAppContentRoute(
	queryClient: QueryClient,
	appId: string,
) {
	await Promise.allSettled([
		queryClient.ensureQueryData(appDetailQueryOptions(appId)),
		queryClient.ensureQueryData(contentSourcesQueryOptions(appId)),
	]);
}

export async function prefetchAppToolsRoute(
	queryClient: QueryClient,
	appId: string,
) {
	await Promise.allSettled([
		queryClient.ensureQueryData(appToolsListQueryOptions(appId)),
		queryClient.ensureQueryData(appAdaptersListQueryOptions(appId)),
	]);
}

export async function prefetchAppSettingsRoute(
	queryClient: QueryClient,
	appId: string,
) {
	await Promise.allSettled([
		queryClient.ensureQueryData(appDetailQueryOptions(appId)),
		queryClient.ensureQueryData(appSecretsListQueryOptions(appId)),
		queryClient.ensureQueryData(tediAppAssignmentsByAppQueryOptions(appId)),
		queryClient.ensureQueryData(tediRosterQueryOptions(TEDI_ROSTER_LIMIT)),
	]);
}
