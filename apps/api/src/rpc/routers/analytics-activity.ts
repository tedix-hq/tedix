import { isPlatformPrincipal } from "@tedix/auth/types";
import { readAnalyticsAuditActivityHistory } from "@tedix/db/queries/analytics-audit/activity";
import { newestArchivedAuditTime } from "@tedix/db/queries/analytics-audit/archive";
import {
	listAnalyticsExecutionAuditRows,
	listAnalyticsTraceActivity,
} from "@tedix/db/queries/analytics-audit/drilldown";
import type { AnalyticsAuditActivityRow } from "@tedix/db/queries/analytics-audit/rows";
import { mergeLogStoreRows } from "@tedix/db/utils/log-store";
import { getExecutionDrilldownFromAE } from "../../lib/analytics-engine-executions";
import { hasAEConfig } from "../../lib/analytics-engine-query";
import type { AuditEventRow } from "../../lib/audit-event-output";
import { buildDrilldownFromAuditRows } from "../../lib/execution-drilldown";
import {
	getToolCallPayloadsFromR2,
	hasR2SqlConfig,
	isMissingR2SqlStore,
	R2SqlInputError,
	R2SqlQueryError,
} from "../../lib/r2-sql";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { readRecentMcpTelemetry } from "../../services/mcp-telemetry-archive";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { authedAnalyticsOs } from "./analytics/implementer";
import { hydrateActivityRows } from "./analytics/activity-hydration";
import { buildHumanActivityReview } from "./analytics/human-activity-review";
import { loadTraceEvidenceSummaries } from "./analytics/trace-evidence-loader";

/**
 * Contract-based getExecutionDrilldown procedure implementation
 * Drills into a single Code Mode execution by executionId.
 */
export const getExecutionDrilldownProcedure =
	authedAnalyticsOs.getExecutionDrilldown
		.use(AUTHZ.analyticsRead)
		.handler(async ({ input, context }) => {
			const { env } = context;
			const { executionId } = input;

			// Enforce org-from-context: scope to the caller's org so an executionId
			// from another tenant resolves to nothing (platform principals pass
			// undefined for full cross-org access).
			const organizationId = analyticsOrgScope(context);
			try {
				const [historical, archived] = await Promise.all([
					listAnalyticsExecutionAuditRows(context.db, {
						executionId,
						organizationId,
					}),
					organizationId
						? readRecentMcpTelemetry(env, { executionId, organizationId })
						: [],
				]);
				const rows = mergeLogStoreRows(
					[
						historical,
						archived
							.filter(
								({ action }) =>
									action.startsWith("mcp.code.") ||
									action.startsWith("mcp.tool."),
							)
							.map(toArchivedActivityRow),
					],
					{ compare: compareAuditActivityTime },
				);
				if (rows.length > 0) {
					const drilldown = buildDrilldownFromAuditRows(rows);
					const contextRow =
						rows.find((r) => r.action.startsWith("mcp.code")) ?? rows[0];
					if (contextRow) {
						const [activity] = await hydrateActivityRows(
							context,
							[
								{
									action: contextRow.action,
									actorId: contextRow.actorId,
									actorType: contextRow.actorType,
									resourceId: contextRow.resourceId,
									timestamp: contextRow.timestamp,
									appId: null,
									durationMs: contextRow.durationMs,
									errorCode: contextRow.errorCode,
									executionId,
									traceId: contextRow.traceId,
									clientId: contextRow.clientId,
									subjectUserId: contextRow.subjectUserId,
									agentTediId: contextRow.agentTediId,
									oauthClientId: contextRow.oauthClientId,
									delegationMode: contextRow.delegationMode,
								},
							],
							organizationId,
						);
						return {
							...drilldown,
							attribution: activity?.attribution ?? null,
							identityCoverage: activity?.identityCoverage ?? null,
						};
					}
					return drilldown;
				}
			} catch (error) {
				console.error("[Analytics] audit drilldown query failed", {
					exception: safeExceptionTopology(error),
				});
			}

			// FALLBACK lane: AE — for executions older than the audit trail, or if
			// the audit query failed. No actor/errorCode available here.
			const fallback = {
				searchedSince: await readSearchedSince(context.db, organizationId),
				execution: null,
				toolCalls: [],
				actor: null,
				traceId: null,
				clientId: null,
				source: "analytics_engine" as const,
			};
			if (!hasAEConfig(env)) return fallback;
			try {
				const ae = await getExecutionDrilldownFromAE(
					env,
					executionId,
					organizationId,
				);
				return { ...fallback, ...ae, source: "analytics_engine" as const };
			} catch (error) {
				console.error("[Analytics] AE execution drilldown query failed", {
					exception: safeExceptionTopology(error),
				});
				return fallback;
			}
		});

/** Where an empty lookup stopped. The answer stands without this hint. */
async function readSearchedSince(
	db: BaseContext["db"],
	organizationId: string | undefined,
): Promise<string | null> {
	try {
		return await newestArchivedAuditTime(db, organizationId);
	} catch (error) {
		console.error("[Analytics] newest archived audit event unavailable", {
			exception: safeExceptionTopology(error),
		});
		return null;
	}
}

const MISSING_PAYLOAD_STORE_MESSAGE =
	"[Analytics] R2 SQL payload store not found; reporting payloads as not configured";

function logR2SqlFailure(message: string, error: unknown) {
	const exception = safeExceptionTopology(error);
	const queryError = error instanceof R2SqlQueryError ? error : undefined;
	console.error({
		message,
		errorName: queryError?.name ?? exception.type,
		status: queryError?.status ?? null,
		exception,
	});
}

/**
 * Contract-based getToolCallPayloads procedure implementation.
 * Reads tool-call request/response payloads from R2 SQL (R2 Data Catalog /
 * Iceberg). Requires traceId or executionId. Returns empty + configured=false
 * when R2 SQL is not configured, and degrades to empty on query error (like the
 * AE procedures) so Tedix OS never hard-fails on a payload drill-down.
 */
export const getToolCallPayloadsProcedure =
	authedAnalyticsOs.getToolCallPayloads
		.use(AUTHZ.analyticsRead)
		.handler(async ({ input, context }) => {
			const { env } = context;
			const { traceId, executionId, toolName, limit } = input;

			if (!traceId && !executionId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Provide traceId or executionId to read tool-call payloads.",
				);
			}

			const configured = hasR2SqlConfig(env);
			if (!configured) return { payloads: [], configured };

			// Payload forensics are tenant-scoped: the query is hard-filtered to
			// the caller's org so a circulating trace id can never read another
			// org's payloads.
			if (!context.organizationId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Organization context is required to read tool-call payloads.",
				);
			}

			try {
				const payloads = await getToolCallPayloadsFromR2(env, {
					organizationId: context.organizationId,
					traceId,
					executionId,
					toolName,
					limit,
				});
				return { payloads, configured };
			} catch (error) {
				if (error instanceof R2SqlInputError) {
					throw createError(ErrorCodes.BAD_REQUEST, error.message);
				}
				if (isMissingR2SqlStore(error)) {
					console.warn(MISSING_PAYLOAD_STORE_MESSAGE);
					return { payloads: [], configured: false };
				}
				logR2SqlFailure("[Analytics] R2 SQL payload query failed", error);
				return { payloads: [], configured };
			}
		});

/**
 * Recent MCP tool/code activity WITH the actor identity, from D1 audit_events
 * (authoritative + unsampled). This is the "who used which tool recently" lane —
 * the question that, answered against sampled AE / shallow R2, misattributes.
 */
export const getRecentActivityProcedure = authedAnalyticsOs.getRecentActivity
	.use(AUTHZ.analyticsRead)
	.handler(async ({ input, context }) => {
		const organizationId = analyticsOrgScope(context);
		const limit = input.limit ?? 50;
		const { rows, searchedSince } = await readAnalyticsAuditActivityHistory(
			context.db,
			{
				organizationId,
				appId: input.appId,
				actorId: input.actorId,
				limit,
			},
		);
		return {
			items: await hydrateActivityRows(context, rows, organizationId),
			searchedSince,
		};
	});

/**
 * Correlate historical D1 and recent Logpush audit events with captured bodies.
 * The archive and body joins require an organization.
 */
export const getTraceActivityProcedure = authedAnalyticsOs.getTraceActivity
	.use(AUTHZ.analyticsRead)
	.handler(async ({ input, context }) => {
		const { env } = context;
		const organizationId = analyticsOrgScope(context);
		const { traceId } = input;
		const [historical, archived] = await Promise.all([
			listAnalyticsTraceActivity(context.db, { traceId, organizationId }),
			organizationId
				? readRecentMcpTelemetry(env, { traceId, organizationId })
				: [],
		]);
		const rows = mergeLogStoreRows<AnalyticsAuditActivityRow & { id: string }>(
			[historical, archived.map(toArchivedActivityRow)],
			{
				compare: compareAuditActivityTime,
			},
		);
		const events = await hydrateActivityRows(context, rows, organizationId);

		let payloadsConfigured = hasR2SqlConfig(env);
		let payloads: Awaited<ReturnType<typeof getToolCallPayloadsFromR2>> = [];
		if (payloadsConfigured && organizationId) {
			try {
				payloads = await getToolCallPayloadsFromR2(env, {
					organizationId,
					traceId,
					limit: 50,
				});
			} catch (error) {
				if (isMissingR2SqlStore(error)) {
					console.warn(MISSING_PAYLOAD_STORE_MESSAGE);
					payloadsConfigured = false;
				} else if (!(error instanceof R2SqlInputError)) {
					// A trace id that fails the allowlist has no stored payloads.
					logR2SqlFailure("[Analytics] trace payload join failed", error);
				}
			}
		}
		const searchedSince =
			events.length === 0
				? await readSearchedSince(context.db, organizationId)
				: null;
		return { events, payloads, payloadsConfigured, searchedSince };
	});

/**
 * Human-readable grouped MCP activity review. This keeps audit_events as the
 * evidence source, then adds the semantic layer operators actually read.
 */
export const getHumanActivityReviewProcedure =
	authedAnalyticsOs.getHumanActivityReview
		.use(AUTHZ.analyticsRead)
		.handler(async ({ input, context }) => {
			const organizationId = analyticsOrgScope(context);
			const now = new Date();
			const windowEnd = input.to ? new Date(input.to) : now;
			const windowStart = input.from
				? new Date(input.from)
				: new Date(windowEnd.getTime() - 24 * 60 * 60 * 1000);
			const startSeconds = Math.floor(windowStart.getTime() / 1000);
			const endSeconds = Math.floor(windowEnd.getTime() / 1000);
			const limit = input.limit ?? 250;
			const { rows, searchedSince } = await readAnalyticsAuditActivityHistory(
				context.db,
				{
					organizationId,
					appId: input.appId,
					actorId: input.actorId,
					window: { startSeconds, endSeconds },
					limit,
				},
			);
			const items = await hydrateActivityRows(context, rows, organizationId);
			const traceEvidenceByTraceId = await loadTraceEvidenceSummaries(
				context,
				organizationId,
				items.map((item) => item.traceId).filter((id): id is string => !!id),
				windowStart.getTime(),
				windowEnd.getTime(),
			);
			return {
				...buildHumanActivityReview({
					items,
					windowStart: windowStart.toISOString(),
					windowEnd: windowEnd.toISOString(),
					payloadsConfigured: hasR2SqlConfig(context.env),
					traceEvidenceByTraceId,
				}),
				searchedSince,
			};
		});

/**
 * The org to scope analytics reads to: undefined for platform principals
 * (full cross-org access), the caller's org otherwise.
 */
function analyticsOrgScope(context: BaseContext): string | undefined {
	if (isPlatformPrincipal(context)) return undefined;
	const orgId = context.organizationId;
	if (!orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Organization context required. Use an org-scoped token.",
		);
	}
	return orgId;
}

export function auditTimestampToIso(value: Date | number | string): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "number") return new Date(value * 1000).toISOString();
	const numeric = Number(value);
	if (Number.isFinite(numeric)) return new Date(numeric * 1000).toISOString();
	return new Date(value).toISOString();
}

function compareAuditActivityTime(
	left: { id: string; timestamp: Date | number | string },
	right: typeof left,
): number {
	return (
		auditTimestampToIso(left.timestamp).localeCompare(
			auditTimestampToIso(right.timestamp),
		) || left.id.localeCompare(right.id)
	);
}

function toArchivedActivityRow(row: AuditEventRow) {
	const metadata = row.metadata;
	return {
		id: row.id,
		action: row.action,
		// The archive contains a hash, so analytics cannot resolve a principal.
		actorId: null,
		actorType: row.actorType,
		resourceId: row.resourceId,
		timestamp: row.timestamp,
		appId: typeof metadata?.appId === "string" ? metadata.appId : null,
		durationMs:
			typeof metadata?.durationMs === "number" ? metadata.durationMs : null,
		errorCode:
			typeof metadata?.errorCode === "string" ? metadata.errorCode : null,
		executionId:
			typeof metadata?.executionId === "string" ? metadata.executionId : null,
		traceId: typeof metadata?.traceId === "string" ? metadata.traceId : null,
		clientId: null,
		subjectUserId: null,
		agentTediId: null,
		oauthClientId: null,
		delegationMode: null,
	};
}
