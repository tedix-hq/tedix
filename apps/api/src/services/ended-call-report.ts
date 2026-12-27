import type { WalletReportHoldResult } from "@tedix/api-contract/schemas/billing-wallet";
import type { ReportEndedCallInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { DbQueryClient } from "@tedix/db/query-client";
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import { walletRpc } from "../lib/wallet-rpc";
import { priceProviderUsage } from "./provider-model-pricing";

/**
 * Shrink an ended call's credit hold to what the call used, so the rest is
 * free for the next reply at once. It charges nothing: the provider's log
 * settles the hold minutes later. A call without a governed rate keeps its
 * whole hold until then.
 */
export async function reportEndedCall(input: {
	db: DbQueryClient;
	env: FleetAuthorityEnv & Parameters<typeof walletRpc>[0];
	request: ReportEndedCallInput;
}): Promise<{ reported: boolean }> {
	const { request } = input;
	const [execution] = await getProviderExecutionsByIds(input.db, [
		request.executionId,
	]);
	if (
		!execution?.billingReservationId ||
		execution.organizationId !== request.organizationId ||
		execution.settlementMode !== "managed"
	)
		return { reported: false };
	const price = await priceProviderUsage(
		input.env,
		{
			provider: execution.provider,
			modelId: execution.requestModel,
			deploymentScope: execution.deploymentScope,
			occurredAt: new Date().toISOString(),
		},
		{
			inputTokens: request.inputTokens,
			outputTokens: request.outputTokens,
			cacheReadTokens: Math.min(
				request.cachedInputTokens ?? 0,
				request.inputTokens,
			),
			cacheWriteTokens: 0,
		},
	);
	if (price.costUsd === null) return { reported: false };
	return (await walletRpc(input.env).wallet(
		request.organizationId,
		"report-hold",
		{
			holdId: execution.billingReservationId,
			providerCostMicros: Math.round(price.costUsd * 1_000_000),
		},
	)) as WalletReportHoldResult;
}
