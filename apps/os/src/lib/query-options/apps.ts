import type { ListCatalogAppsInput } from "@tedix/api-contract/schemas/catalog-apps";
import { osQuery } from "@/lib/os-query-options";
import { osDirectReadApi } from "@/lib/api";

export const appListQueryOptions = (limit: number, query?: string) =>
	osQuery.apps.list.queryOptions({
		input: { limit, ...(query ? { query } : {}) },
	});

export const installedAppsQueryOptions = () =>
	osQuery.apps.list.infiniteOptions({
		input: (offset: number) => ({ limit: 100, offset }),
		initialPageParam: 0,
		getNextPageParam: ({ pagination }) =>
			pagination.hasMore ? pagination.offset + pagination.limit : undefined,
	});

export const tediAppAssignmentsQueryOptions = (tediId: string) =>
	osQuery.tediAppAssignments.listByTedi.queryOptions({ input: { tediId } });

// ---------------------------------------------------------------------------
// App Store (/apps/store)
// ---------------------------------------------------------------------------

export const catalogListQueryOptions = (input: ListCatalogAppsInput) =>
	osQuery.catalog.list.queryOptions({ input });

export const catalogCategoriesQueryOptions = () =>
	osQuery.catalog.getCategories.queryOptions({ input: {} });

export const catalogStatsQueryOptions = () =>
	osQuery.catalog.getStats.queryOptions({ input: {} });

export const catalogHealthSummaryQueryOptions = () =>
	osQuery.catalog.getHealthSummary.queryOptions({ input: {} });

export const catalogRecentChangesQueryOptions = () =>
	osQuery.catalog.getRecentChanges.queryOptions({ input: { limit: 20 } });

export const catalogSyncLogsQueryOptions = () =>
	osQuery.catalog.getSyncLogs.queryOptions({ input: { limit: 10 } });

export const catalogAppDetailQueryOptions = (slug: string) =>
	osQuery.catalog.getBySlug.queryOptions({ input: { slug } });

export const catalogToolTestsQueryOptions = (catalogAppId: string) =>
	osQuery.catalog.getToolTests.queryOptions({
		input: { catalogAppId, limit: 20, offset: 0 },
	});

export const catalogToolTestStatsQueryOptions = () =>
	osQuery.catalog.getToolTestStats.queryOptions({ input: {} });

export const catalogDriftReportsQueryOptions = (catalogAppId: string) =>
	osQuery.catalog.getDriftReports.queryOptions({ input: { catalogAppId } });

export const catalogAppChangelogQueryOptions = (catalogAppId: string) =>
	osQuery.catalog.getAppChangelog.queryOptions({
		input: { id: catalogAppId, limit: 10 },
	});

/**
 * The app detail read shared by the /apps/$appId layout loader, the Overview
 * tab (widget previews), Content (sync interval on metadata), and Settings
 * (details form, MCP config). One `getByIdWithTools` entry is the app-record
 * source of truth on this surface — `apps.get` is deliberately NOT read here,
 * so an `apps.update` invalidation of the apps domain reaches every reader.
 */
export const appDetailQueryOptions = (appId: string) =>
	osQuery.apps.getByIdWithTools.queryOptions({ input: { appId } });

export const appLiveToolHealthQueryOptions = (appSlug: string) => {
	const input = {
		appSlug,
		authStrategy: "auto",
		tasksExtension: "ignore",
		includeTools: true,
	} as const;
	return osQuery.mcpHealth.run.queryOptions({
		input,
		queryFn: ({ signal }) => osDirectReadApi.mcpHealth.run(input, { signal }),
		staleTime: 60_000,
		retry: false,
		refetchOnWindowFocus: false,
	});
};

export const appEffectiveConfigQueryOptions = (appId: string) =>
	osQuery.controlPlane.getEffectiveAppConfig.queryOptions({
		input: { appId },
	});

export const appConfigVersionsQueryOptions = (appId: string) =>
	osQuery.apps.listConfigVersions.queryOptions({ input: { appId } });

// ---------------------------------------------------------------------------
// App management (/apps/$appId sub-routes)
// ---------------------------------------------------------------------------

/**
 * List limits that are part of the generated key's INPUT — the route loader
 * and the mounted surface must pass the identical number or they warm and read
 * two different cache entries.
 */
/** Rows per server-owned page in the tools collection. */
export const APP_TOOLS_PAGE_SIZE = 25;

export const APP_ANALYTICS_TOOL_LIMIT = 50;

export const APP_RECENT_EXECUTIONS_LIMIT = 20;

export const APP_RECENT_ACTIVITY_LIMIT = 50;

export const APP_ACTIVITY_REVIEW_LIMIT = 250;

export const APP_TOOL_CALL_PAYLOADS_LIMIT = 5;

export interface AppAnalyticsRange {
	from: string;
	to: string;
}

/**
 * The analytics window (last 30 days), snapped to the minute. The from/to
 * timestamps are part of every analytics generated key, so the loader and the
 * mounted surface — which call this independently — must compute the identical
 * strings within the same minute to share cache entries.
 */
export function appAnalyticsRange(now: Date = new Date()): AppAnalyticsRange {
	const end = new Date(now);
	end.setSeconds(0, 0);
	const start = new Date(end);
	start.setDate(end.getDate() - 30);
	return { from: start.toISOString(), to: end.toISOString() };
}

export const widgetLifecycleHealthQueryOptions = (
	range: AppAnalyticsRange & { installationId?: string },
) => osQuery.analytics.getWidgetLifecycleHealth.queryOptions({ input: range });

export const appToolsListQueryOptions = (
	appId: string,
	options: { page?: number; query?: string } = {},
) =>
	osQuery.appTools.list.queryOptions({
		input: {
			appId,
			limit: APP_TOOLS_PAGE_SIZE,
			offset: Math.max(0, (options.page ?? 1) - 1) * APP_TOOLS_PAGE_SIZE,
			...(options.query ? { query: options.query } : {}),
		},
	});

export const appAdaptersListQueryOptions = (appId: string) =>
	osQuery.appAdapters.list.queryOptions({ input: { appId } });

export const contentSourcesQueryOptions = (appId: string) =>
	osQuery.content.listSources.queryOptions({ input: { appId } });

export const appSecretsListQueryOptions = (appId: string) =>
	osQuery.appSecrets.list.queryOptions({ input: { appId } });

export const mcpServerStatusQueryOptions = (appId: string) =>
	osQuery.mcpServer.getStatus.queryOptions({ input: { appId } });

export const tediAppAssignmentsByAppQueryOptions = (appId: string) =>
	osQuery.tediAppAssignments.listByApp.queryOptions({ input: { appId } });

/** Session metrics with period-over-period deltas (Analytics Engine). */
export const appMetricsQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) => osQuery.analytics.getMetrics.queryOptions({ input: { appId, ...range } });

export const appAnalyticsSummaryQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getAppSummary.queryOptions({ input: { appId, ...range } });

export const appToolBreakdownQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getAppToolBreakdown.queryOptions({
		input: { appId, ...range, limit: APP_ANALYTICS_TOOL_LIMIT },
	});

export const appTimeSeriesQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getAppTimeSeries.queryOptions({
		input: { appId, ...range, granularity: "day" },
	});

export const appRecentExecutionsQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getRecentExecutions.queryOptions({
		input: { appId, ...range, limit: APP_RECENT_EXECUTIONS_LIMIT },
	});

export const appFreshnessQueryOptions = (appId: string) =>
	osQuery.analytics.getAppFreshness.queryOptions({ input: { appId } });

export const appRecentActivityQueryOptions = (appId: string) =>
	osQuery.analytics.getRecentActivity.queryOptions({
		input: { appId, limit: APP_RECENT_ACTIVITY_LIMIT },
	});

export const appHumanActivityReviewQueryOptions = (appId: string) =>
	osQuery.analytics.getHumanActivityReview.queryOptions({
		input: { appId, limit: APP_ACTIVITY_REVIEW_LIMIT },
	});

export const appCodemodeSummaryQueryOptions = (
	appId: string,
	range: AppAnalyticsRange,
) =>
	osQuery.analytics.getCodemodeAnalyticsSummary.queryOptions({
		input: { appId, ...range, limit: APP_ANALYTICS_TOOL_LIMIT },
	});

export const executionDrilldownQueryOptions = (executionId: string) =>
	osQuery.analytics.getExecutionDrilldown.queryOptions({
		input: { executionId },
	});

export const traceActivityQueryOptions = (traceId: string) =>
	osQuery.analytics.getTraceActivity.queryOptions({ input: { traceId } });

export const toolCallPayloadsQueryOptions = (
	executionId: string,
	toolName: string,
) =>
	osQuery.analytics.getToolCallPayloads.queryOptions({
		input: { executionId, toolName, limit: APP_TOOL_CALL_PAYLOADS_LIMIT },
	});

/** `appGating.installedEligibility` declares no `.input()`. */
export const installedAppEligibilityQueryOptions = () =>
	osQuery.appGating.installedEligibility.queryOptions({});

export const tediRuntimeToolsQueryOptions = (tediId: string) =>
	osQuery.appGating.runtimeTools.queryOptions({ input: { tediId } });

export const appGatewayMembershipQueryOptions = (appId: string) =>
	osQuery.apps.getGatewayMembership.queryOptions({ input: { appId } });

export const appGatewayMembershipsQueryOptions = () =>
	osQuery.apps.listGatewayMemberships.queryOptions({});
