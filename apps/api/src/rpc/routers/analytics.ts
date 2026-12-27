import { isPlatformPrincipal } from "@tedix/auth/types";
import { getOrganizationIdForApp } from "@tedix/db/queries/analytics";
import {
	AuditPeriodTooLargeError,
	getAnalyticsAppFreshness,
} from "@tedix/db/queries/analytics-audit/freshness";
import {
	getAppMetricsFromAE,
	getAppToolBreakdownFromAE,
} from "../../lib/analytics-engine";
import {
	getAppSummaryFromAE,
	getAppTimeSeriesFromAE,
} from "../../lib/analytics-engine-apps";
import {
	hasCodemodeAEConfig,
	queryCodemodeAnalyticsSummary,
} from "../../lib/analytics-engine-codemode";
import { getRecentExecutionsFromAE } from "../../lib/analytics-engine-executions";
import {
	hasAEConfig,
	logAEQueryFailure,
} from "../../lib/analytics-engine-query";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import {
	auditTimestampToIso,
	getExecutionDrilldownProcedure,
	getHumanActivityReviewProcedure,
	getRecentActivityProcedure,
	getToolCallPayloadsProcedure,
	getTraceActivityProcedure,
} from "./analytics-activity";
import {
	correlateEmbeddedAttentionFollowUpsProcedure,
	getEmbeddedProviderActivityProcedure,
	trackEmbeddedAttentionOutcomeProcedure,
} from "./analytics-embedded";
import {
	getExternalAgentValidationSloProcedure,
	getWidgetLifecycleHealthProcedure,
} from "./analytics-health";
import {
	getSkillRetrievalUtilityProcedure,
	getTediObservabilitySnapshotProcedure,
} from "./analytics-tedi-observability";
import {
	trackEmbeddedWidgetLifecycleProcedure,
	trackWidgetEventsProcedure,
	trackWidgetLifecycleProcedure,
} from "./analytics-widget-events";
import { analyticsOs, authedAnalyticsOs } from "./analytics/implementer";

/**
 * Contract-based getMetrics procedure implementation
 */
export const getMetricsProcedure = authedAnalyticsOs.getMetrics
	.use(AUTHZ.analyticsRead)
	.handler(async ({ input, context }) => {
		const { env } = context;
		const { appId, from, to } = input;

		// Enforce org-from-context: caller may only read their own org's app
		// (platform principals may read cross-org). App-scoped metrics below
		// filter by appId, not org, so the resolved org is only used for access.
		await resolveAppOrgScoped(context, appId);

		const fallback = {
			totalSessions: 0,
			sessionsChange: undefined,
			avgMessages: 0,
			avgMessagesChange: undefined,
			successRate: 0,
			successRateChange: undefined,
		};

		// Query Analytics Engine SQL API (sole metrics source for tool calls)
		if (!hasAEConfig(env)) return fallback;

		try {
			return await getAppMetricsFromAE(env, appId, from, to);
		} catch (error) {
			logAEQueryFailure("getMetrics", error);
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Analytics could not be loaded",
				error,
			);
		}
	});

/**
 * Contract-based getAppToolBreakdown procedure implementation
 */
export const getAppToolBreakdownProcedure =
	authedAnalyticsOs.getAppToolBreakdown
		.use(AUTHZ.analyticsRead)
		.handler(async ({ input, context }) => {
			const { env } = context;
			const { appId, from, to, limit } = input;

			// Enforce org-from-context before reading app telemetry.
			await resolveAppOrgScoped(context, appId);

			if (!hasAEConfig(env)) return { tools: [] };

			try {
				const tools = await getAppToolBreakdownFromAE(
					env,
					appId,
					from,
					to,
					limit,
				);
				return { tools };
			} catch (error) {
				logAEQueryFailure("getAppToolBreakdown", error);
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Analytics could not be loaded",
					error,
				);
			}
		});

/**
 * Contract-based getAppSummary procedure implementation
 */
export const getAppSummaryProcedure = authedAnalyticsOs.getAppSummary
	.use(AUTHZ.analyticsRead)
	.handler(async ({ input, context }) => {
		const { env } = context;
		const { appId, from, to } = input;

		// Enforce org-from-context before reading app telemetry.
		await resolveAppOrgScoped(context, appId);

		const fallback = {
			totalEvents: 0,
			toolCalls: 0,
			promptCalls: 0,
			codeExecs: 0,
			successRate: 0,
			avgDurationMs: 0,
			uniqueUsers: 0,
			uniqueCallerTypes: [],
		};

		if (!hasAEConfig(env)) return fallback;

		try {
			return await getAppSummaryFromAE(env, appId, from, to);
		} catch (error) {
			logAEQueryFailure("getAppSummary", error);
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Analytics could not be loaded",
				error,
			);
		}
	});

/**
 * Contract-based getAppTimeSeries procedure implementation
 * Returns time-bucketed event metrics for an app.
 */
export const getAppTimeSeriesProcedure = authedAnalyticsOs.getAppTimeSeries
	.use(AUTHZ.analyticsRead)
	.handler(async ({ input, context }) => {
		const { env } = context;
		const { appId, from, to, granularity } = input;

		// Enforce org-from-context before reading app telemetry.
		await resolveAppOrgScoped(context, appId);

		if (!hasAEConfig(env)) return { buckets: [] };

		try {
			const buckets = await getAppTimeSeriesFromAE(
				env,
				appId,
				from,
				to,
				granularity,
			);
			return { buckets };
		} catch (error) {
			logAEQueryFailure("getAppTimeSeries", error);
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Analytics could not be loaded",
				error,
			);
		}
	});

/**
 * Contract-based getRecentExecutions procedure implementation
 * Lists recent Code Mode executions for drill-down navigation.
 */
export const getRecentExecutionsProcedure =
	authedAnalyticsOs.getRecentExecutions
		.use(AUTHZ.analyticsRead)
		.handler(async ({ input, context }) => {
			const { env } = context;
			const { appId, from, to, limit } = input;

			// Enforce org-from-context before reading app telemetry.
			await resolveAppOrgScoped(context, appId);

			if (!hasAEConfig(env)) return { executions: [] };

			try {
				const executions = await getRecentExecutionsFromAE(
					env,
					appId,
					from,
					to,
					limit,
				);
				return { executions };
			} catch (error) {
				logAEQueryFailure("getRecentExecutions", error);
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Analytics could not be loaded",
					error,
				);
			}
		});

/**
 * Contract-based getAppFreshness procedure implementation.
 * Reads the audit trail directly so Tedix OS can show current-window
 * activity even while AE aggregates are delayed or intentionally bucketed.
 */
export const getAppFreshnessProcedure = authedAnalyticsOs.getAppFreshness
	.use(AUTHZ.analyticsRead)
	.handler(async ({ input, context }) => {
		const { appId } = input;
		const organizationId = await resolveAppOrgScoped(context, appId);
		const now = new Date();
		const windowEnd = input.windowEnd ? new Date(input.windowEnd) : now;
		const windowStart = input.windowStart
			? new Date(input.windowStart)
			: new Date(
					Date.UTC(
						windowEnd.getUTCFullYear(),
						windowEnd.getUTCMonth(),
						windowEnd.getUTCDate(),
						windowEnd.getUTCHours(),
						0,
						0,
						0,
					),
				);
		const windowStartSeconds = Math.floor(windowStart.getTime() / 1000);
		const windowEndSeconds = Math.floor(windowEnd.getTime() / 1000);

		const { countsRow, latestRow } = await getAnalyticsAppFreshness(
			context.db,
			{
				organizationId,
				appId,
				windowStartSeconds,
				windowEndSeconds,
			},
		).catch((error: unknown) => {
			if (!(error instanceof AuditPeriodTooLargeError)) throw error;
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This period holds too many old events to count. Choose a shorter period.",
			);
		});

		return {
			windowStart: windowStart.toISOString(),
			windowEnd: windowEnd.toISOString(),
			currentWindow: {
				totalEvents: Number(countsRow?.totalEvents ?? 0),
				toolExecutions: Number(countsRow?.toolExecutions ?? 0),
				codeExecutions: Number(countsRow?.codeExecutions ?? 0),
				toolErrors: Number(countsRow?.toolErrors ?? 0),
			},
			latestAuditEvent: latestRow
				? {
						action: latestRow.action,
						resourceId: latestRow.resourceId,
						timestamp: auditTimestampToIso(latestRow.timestamp),
						durationMs: nullableNumber(latestRow.durationMs),
						executionId: latestRow.executionId,
						traceId: latestRow.traceId,
						toolCount: nullableNumber(latestRow.toolCount),
						namespaceCount: nullableNumber(latestRow.namespaceCount),
					}
				: null,
		};
	});

/**
 * Contract-based getCodemodeAnalyticsSummary procedure implementation.
 *
 * Reads from the Code Mode Analytics Engine dataset written directly by
 * apps/mcp.
 * No appId → org-scoped. With appId → additionally filtered to that app.
 * Platform principals read cross-org (no org filter).
 * Returns empty when CF_ACCOUNT_ID / token are not configured.
 */
export const getCodemodeAnalyticsSummaryProcedure =
	authedAnalyticsOs.getCodemodeAnalyticsSummary
		.use(AUTHZ.analyticsRead)
		.handler(async ({ input, context }) => {
			const { env } = context;
			const { from, to, appId, limit } = input;

			const fallback = {
				byNamespace: [],
				topTools: [],
				execSummary: {
					totalExecs: 0,
					successExecs: 0,
					failedExecs: 0,
					successRate: 0,
					avgDurationMs: 0,
					avgToolCount: 0,
					avgNamespaceCount: 0,
				},
			};

			if (!hasCodemodeAEConfig(env)) return fallback;

			// Enforce org-scoped access: platform principals get full cross-org read;
			// tenant callers are filtered to their own org. When appId is provided,
			// also verify the caller has access to that app.
			const organizationId = isPlatformPrincipal(context)
				? undefined
				: (context.organizationId ?? undefined);

			if (!isPlatformPrincipal(context) && appId) {
				await resolveAppOrgScoped(context, appId);
			}

			try {
				return await queryCodemodeAnalyticsSummary(env, from, to, {
					organizationId,
					appId,
					limit,
				});
			} catch (error) {
				console.error("[Analytics] Codemode AE query failed", {
					exception: safeExceptionTopology(error),
				});
				return fallback;
			}
		});

/**
 * Contract-based router using os.router() pattern
 * This enforces that all procedures match the contract
 *
 * Note: Uses base implementer (analyticsOs) to allow mixed auth:
 * - getMetrics: user auth (Tedix OS)
 * - trackWidgetEvents: service auth (MCP internal)
 */
export const analyticsContractRouter = analyticsOs.router({
	getMetrics: getMetricsProcedure,
	getAppToolBreakdown: getAppToolBreakdownProcedure,
	getAppSummary: getAppSummaryProcedure,
	getAppTimeSeries: getAppTimeSeriesProcedure,
	getRecentExecutions: getRecentExecutionsProcedure,
	getAppFreshness: getAppFreshnessProcedure,
	getExecutionDrilldown: getExecutionDrilldownProcedure,
	getToolCallPayloads: getToolCallPayloadsProcedure,
	getRecentActivity: getRecentActivityProcedure,
	getTraceActivity: getTraceActivityProcedure,
	getHumanActivityReview: getHumanActivityReviewProcedure,
	getTediObservabilitySnapshot: getTediObservabilitySnapshotProcedure,
	getSkillRetrievalUtility: getSkillRetrievalUtilityProcedure,
	getCodemodeAnalyticsSummary: getCodemodeAnalyticsSummaryProcedure,
	getExternalAgentValidationSlo: getExternalAgentValidationSloProcedure,
	getWidgetLifecycleHealth: getWidgetLifecycleHealthProcedure,
	getEmbeddedProviderActivity: getEmbeddedProviderActivityProcedure,
	trackEmbeddedWidgetLifecycle: trackEmbeddedWidgetLifecycleProcedure,
	trackWidgetLifecycle: trackWidgetLifecycleProcedure,
	trackWidgetEvents: trackWidgetEventsProcedure,
	trackEmbeddedAttentionOutcome: trackEmbeddedAttentionOutcomeProcedure,
	correlateEmbeddedAttentionFollowUps:
		correlateEmbeddedAttentionFollowUpsProcedure,
});

/**
 * Resolve the organization that owns `appId` and enforce the org-from-context
 * invariant: a non-platform caller may only read analytics for apps in their
 * own org. Platform principals (platform:admin / platform:admin) may read cross-org.
 * Mirrors `requireAppForOrg` in apps.ts.
 */
async function resolveAppOrgScoped(
	context: BaseContext,
	appId: string,
): Promise<string> {
	const organizationId = await getOrganizationIdForApp(context.db, appId);
	if (!organizationId) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"App not found or missing organization",
		);
	}
	if (
		!isPlatformPrincipal(context) &&
		organizationId !== context.organizationId
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"You do not have access to this app",
		);
	}
	return organizationId;
}

function nullableNumber(value: unknown): number | null {
	if (value == null) return null;
	const numberValue = Number(value);
	return Number.isFinite(numberValue) ? numberValue : null;
}
