import { and, eq, or } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	type NewTediCallCost,
	tediCallCosts as schemaTediCallCosts,
} from "../schema/tedi-usage";

export interface GatewayReportedReceiptCost {
	gatewayLogId: string;
	costUsd: number;
	success: boolean;
}

export function buildSettleGatewayReportedReceiptCostStatement(
	db: DbClient,
	gatewayId: string,
	source: string,
	receipt: GatewayReportedReceiptCost,
) {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	return db
		.update(tediCallCosts)
		.set({
			estimatedCostUsd: receipt.costUsd,
			rawReportedCostUsd: receipt.costUsd,
			costBasis: "gateway_reported",
			costReason: null,
			success: receipt.success,
			dataQuality: receipt.success ? "ok" : "quarantined_failed",
		})
		.where(
			and(
				eq(tediCallCosts.gatewayId, gatewayId),
				eq(tediCallCosts.gatewayLogId, receipt.gatewayLogId),
				or(
					eq(tediCallCosts.source, source),
					eq(tediCallCosts.costReason, "awaiting_gateway_cost"),
				),
				eq(tediCallCosts.costBasis, "unknown"),
			),
		);
}

export interface VoiceCallCostEstimateParams {
	gatewayLogId: string;
	organizationId: string | null;
	estimatedCostUsd: number;
	rateVersionId: string;
}

export function buildSettleVoiceCallCostEstimateStatement(
	db: DbClient,
	params: VoiceCallCostEstimateParams,
) {
	const tediCallCosts = coreTable(db, schemaTediCallCosts);
	return db
		.update(tediCallCosts)
		.set({
			estimatedCostUsd: params.estimatedCostUsd,
			rateVersionId: params.rateVersionId,
			costBasis: "governed_estimate",
			costReason: null,
			dataQuality: "ok",
		})
		.where(
			and(
				eq(tediCallCosts.gatewayLogId, params.gatewayLogId),
				params.organizationId
					? eq(tediCallCosts.orgId, params.organizationId)
					: undefined,
				eq(tediCallCosts.costBasis, "unknown"),
			),
		);
}

export const PROVIDER_KEY_USAGE_ESTIMATE =
	"provider_usage_estimated_before_dispatch";

export interface ProviderKeyCallCostIdentity {
	organizationId: string;
	executionId: string;
}

export type ProviderKeyCallCostActual = Pick<
	NewTediCallCost,
	| "inputTokens"
	| "outputTokens"
	| "totalTokens"
	| "cacheReadTokens"
	| "cacheWriteTokens"
	| "estimatedCostUsd"
	| "rateVersionId"
	| "callDurationMs"
>;

function providerKeyCallCostEstimatePredicate(
	cost: typeof schemaTediCallCosts,
	params: ProviderKeyCallCostIdentity,
) {
	return and(
		eq(cost.orgId, params.organizationId),
		eq(cost.executionId, params.executionId),
		eq(cost.gatewayLogId, `provider-key:${params.executionId}`),
		eq(cost.costReason, PROVIDER_KEY_USAGE_ESTIMATE),
	);
}

export function buildDeleteProviderKeyCallCostEstimateStatement(
	db: DbQueryClient,
	params: ProviderKeyCallCostIdentity,
) {
	const cost = coreTable(db, schemaTediCallCosts);
	return db
		.delete(cost)
		.where(providerKeyCallCostEstimatePredicate(cost, params));
}

export function buildUpdateProviderKeyCallCostEstimateStatement(
	db: DbQueryClient,
	params: ProviderKeyCallCostIdentity,
	actual: ProviderKeyCallCostActual,
) {
	const cost = coreTable(db, schemaTediCallCosts);
	return db
		.update(cost)
		.set({ ...actual, costReason: null })
		.where(providerKeyCallCostEstimatePredicate(cost, params))
		.returning();
}
