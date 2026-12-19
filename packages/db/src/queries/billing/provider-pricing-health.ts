/** Provider pricing health: recent source observations without cost evidence. */

import { and, desc, gte, isNull, lt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { likeText } from "../../core-store/dialect";
import { tediCallCosts } from "../../schema/tedi-usage";
import {
	effectiveCallCostsRelation,
	reviewedCostMicros,
	sourceRetiredProjection,
} from "./effective-call-costs";
import { wholeSum } from "./provider-health-sql";

/** Recent source observations, independent of tenant attribution or settlement. */
export async function getRecentProviderPricingHealth(
	db: DbClient,
	window: { sinceInclusive: string; untilExclusive: string },
) {
	if (
		!Number.isFinite(Date.parse(window.sinceInclusive)) ||
		!Number.isFinite(Date.parse(window.untilExclusive)) ||
		window.sinceInclusive >= window.untilExclusive
	)
		throw new Error("Invalid provider pricing health window");
	// One statement gives totals and bounded examples from the same snapshot.
	// Window aggregates run over every group BEFORE LIMIT, not only examples.
	const calls = coreTable(db, tediCallCosts);
	const observations = db.$with("observations").as(
		db
			.select({
				provider: calls.provider,
				model: calls.model,
				gatewayId: calls.gatewayId,
				providerResource: calls.providerResource,
				providerBaseUrl: calls.providerBaseUrl,
				deployment: calls.deployment,
				totalTokens: calls.totalTokens,
				orgId: calls.orgId,
				billingReservationId: calls.billingReservationId,
				snapshotAt: calls.snapshotAt,
				reason: sql<string>`CASE
					WHEN ${calls.costReason} IN ('missing_rate', 'ambiguous_rate', 'ambiguous_scope', 'invalid_usage',
						'missing_execution', 'unverified_execution', 'rate_authority_unavailable', 'rate_lookup_failed', 'invalid_timestamp') THEN ${calls.costReason}
					WHEN ${calls.costReason} IS NOT NULL THEN 'unknown_reason'
					WHEN ${calls.dataQuality} = 'quarantined_failed' THEN 'failed_usage_unknown'
					ELSE 'missing_cost_evidence'
				END`.as("reason"),
			})
			.from(calls)
			.where(
				and(
					gte(calls.snapshotAt, window.sinceInclusive),
					lt(calls.snapshotAt, window.untilExclusive),
					sql`${calls.provider} IN ('azure-openai', 'workers-ai')`,
					sql`(${calls.source} = 'ai-gateway-log' OR ${likeText(db, calls.source, "ai-gateway-log:%")})`,
					isNull(calls.usageKind),
					sql`${calls.source} NOT IN ('ai-gateway-log:voice-stt', 'ai-gateway-log:voice-tts')`,
					sql`(${calls.dataQuality} = 'quarantined_no_pricing' OR ${calls.costBasis} = 'unknown' OR ${calls.estimatedCostUsd} IS NULL)`,
				),
			),
	);
	const grouped = db.$with("grouped").as(
		db
			.select({
				provider: observations.provider,
				model: observations.model,
				gatewayId: observations.gatewayId,
				providerResource: observations.providerResource,
				providerBaseUrl: observations.providerBaseUrl,
				deployment: observations.deployment,
				reason: observations.reason,
				rowCount: sql<number>`COUNT(*)`.as("row_count"),
				tokens: wholeSum(
					db,
					sql`COALESCE(SUM(${observations.totalTokens}), 0)`,
				).as("tokens"),
				unattributedCount:
					sql<number>`SUM(CASE WHEN ${observations.orgId} IS NULL THEN 1 ELSE 0 END)`.as(
						"unattributed_count",
					),
				unreservedCount:
					sql<number>`SUM(CASE WHEN ${observations.billingReservationId} IS NULL THEN 1 ELSE 0 END)`.as(
						"unreserved_count",
					),
				firstAt: sql<string>`MIN(${observations.snapshotAt})`.as("first_at"),
				lastAt: sql<string>`MAX(${observations.snapshotAt})`.as("last_at"),
			})
			.from(observations)
			.groupBy(
				observations.provider,
				observations.model,
				observations.gatewayId,
				observations.providerResource,
				observations.providerBaseUrl,
				observations.deployment,
				observations.reason,
			),
	);
	const groups = (await db
		.with(observations, grouped)
		.select({
			provider: grouped.provider,
			model: grouped.model,
			gatewayId: grouped.gatewayId,
			providerResource: grouped.providerResource,
			providerOrigin: grouped.providerBaseUrl,
			deployment: grouped.deployment,
			reason: grouped.reason,
			rowCount: grouped.rowCount,
			tokens: grouped.tokens,
			unattributedCount: grouped.unattributedCount,
			unreservedCount: grouped.unreservedCount,
			firstObservedAt: grouped.firstAt,
			lastObservedAt: grouped.lastAt,
			totalRows: wholeSum(db, sql`SUM(${grouped.rowCount}) OVER ()`),
			totalTokens: wholeSum(db, sql`SUM(${grouped.tokens}) OVER ()`),
			totalUnattributed: wholeSum(
				db,
				sql`SUM(${grouped.unattributedCount}) OVER ()`,
			),
			totalUnreserved: wholeSum(
				db,
				sql`SUM(${grouped.unreservedCount}) OVER ()`,
			),
			missingRateRows: wholeSum(
				db,
				sql`SUM(CASE WHEN ${grouped.reason} = 'missing_rate' THEN ${grouped.rowCount} ELSE 0 END) OVER ()`,
			),
			totalGroups: sql<number>`COUNT(*) OVER ()`,
			firstAt: sql<string>`MIN(${grouped.firstAt}) OVER ()`,
			lastAt: sql<string>`MAX(${grouped.lastAt}) OVER ()`,
		})
		.from(grouped)
		.orderBy(
			desc(grouped.rowCount),
			grouped.provider,
			grouped.model,
			grouped.gatewayId,
			grouped.providerResource,
			grouped.providerBaseUrl,
			grouped.deployment,
			grouped.reason,
		)
		.limit(10)) as Array<{
		provider: string;
		model: string;
		gatewayId: string | null;
		providerResource: string | null;
		providerOrigin: string | null;
		deployment: string | null;
		reason: string;
		rowCount: number;
		tokens: number;
		unattributedCount: number;
		unreservedCount: number;
		firstObservedAt: string;
		lastObservedAt: string;
		totalRows: number;
		totalTokens: number;
		totalUnattributed: number;
		totalUnreserved: number;
		missingRateRows: number;
		totalGroups: number;
		firstAt: string;
		lastAt: string;
	}>;
	const first = groups[0];
	const reviewed = await db
		.select({
			reviewedEstimateRowCount: sql<number>`COUNT(${reviewedCostMicros})`,
			reviewedEstimateTokens: wholeSum(
				db,
				sql`COALESCE(SUM(CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${tediCallCosts.totalTokens} ELSE 0 END),0)`,
			),
			reviewedEstimateMicros: wholeSum(
				db,
				sql`COALESCE(SUM(${reviewedCostMicros}),0)`,
			),
			sourceRetiredRowCount: wholeSum(
				db,
				sql`COALESCE(SUM(${sourceRetiredProjection}),0)`,
			),
		})
		.from(effectiveCallCostsRelation(undefined, db))
		.where(
			and(
				gte(tediCallCosts.snapshotAt, window.sinceInclusive),
				lt(tediCallCosts.snapshotAt, window.untilExclusive),
				sql`${tediCallCosts.provider} IN ('azure-openai','workers-ai')`,
				isNull(tediCallCosts.usageKind),
			),
		);
	return {
		...reviewed[0]!,
		affectedRows: first?.totalRows ?? 0,
		affectedTokens: first?.totalTokens ?? 0,
		unattributedRows: first?.totalUnattributed ?? 0,
		unreservedRows: first?.totalUnreserved ?? 0,
		missingRateRows: first?.missingRateRows ?? 0,
		firstObservedAt: first?.firstAt ?? null,
		lastObservedAt: first?.lastAt ?? null,
		omittedGroupCount: Math.max(0, (first?.totalGroups ?? 0) - groups.length),
		groups: groups.map(
			({
				provider,
				model,
				gatewayId,
				providerResource,
				providerOrigin,
				deployment,
				reason,
				rowCount,
				tokens,
				unattributedCount,
				unreservedCount,
				firstObservedAt,
				lastObservedAt,
			}) => ({
				provider,
				model,
				gatewayId,
				providerResource,
				providerOrigin,
				deployment,
				reason,
				rowCount,
				tokens,
				unattributedCount,
				unreservedCount,
				firstObservedAt,
				lastObservedAt,
			}),
		),
	};
}
