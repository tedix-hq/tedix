import type { WalletReportHoldResult } from "@tedix/api-contract/schemas/billing-wallet";
import {
	autoRoutedPricingIdentity,
	readProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import type { ReportEndedCallInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { DbQueryClient } from "@tedix/db/query-client";
import { coreDb, trackCoreStoreWork } from "@tedix/db/core-store/scope";
import { reportEndedCallUsage } from "@tedix/workers-ai/ended-call-usage";
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import { walletRpc } from "../lib/wallet-rpc";
import { priceProviderUsage } from "./provider-model-pricing";

type ReportEnv = FleetAuthorityEnv & Parameters<typeof walletRpc>[0];
type AdmittedCall = {
	organizationId?: string;
	executionId?: string;
	billingReservationId?: string;
};

/** Keep the store open through the report, even if the API returns first. */
export async function reportApiCall(
	env: ReportEnv,
	call: AdmittedCall,
	usage: {
		inputTokens: number | null;
		outputTokens: number | null;
		cachedInputTokens?: number;
		cacheWriteTokens?: number;
	},
	routedModel?: string,
) {
	const { organizationId, executionId, billingReservationId } = call;
	const { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens } =
		usage;
	if (
		!billingReservationId ||
		!organizationId ||
		!executionId ||
		inputTokens == null ||
		outputTokens == null
	)
		return;
	try {
		const report = reportEndedCall({
			db: coreDb(env),
			env,
			request: {
				organizationId,
				executionId,
				inputTokens,
				outputTokens,
				cachedInputTokens,
				...(cacheWriteTokens ? { cacheWriteTokens } : {}),
			},
			routedModel,
		});
		trackCoreStoreWork(report);
		await report;
	} catch (error) {
		console.warn("Ended API call usage not reported", {
			executionId,
			error: error instanceof Error ? error.name : "unknown",
		});
	}
}

export function observeApiResponse(
	env: ReportEnv,
	call: AdmittedCall,
	response: Response,
) {
	const { organizationId, executionId } = call;
	if (!call.billingReservationId || !organizationId || !executionId)
		return response;
	const routedModel = response.headers
		.get("cf-aig-routed-model")
		?.trim()
		.replace(/^workers-ai\//, "");
	return reportEndedCallUsage(
		response,
		{ organizationId, executionId },
		(usage) => reportApiCall(env, call, usage, routedModel),
	);
}

/**
 * Shrink an ended call's credit hold to what the call used, so the rest is
 * free for the next reply at once. It charges nothing: the provider's log
 * settles the hold minutes later. A call without a governed rate keeps its
 * whole hold until then.
 */
export async function reportEndedCall(input: {
	db: DbQueryClient;
	env: ReportEnv;
	request: ReportEndedCallInput;
	routedModel?: string;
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
	const routed =
		input.routedModel && execution.requestModel === "cloudflare/auto"
			? autoRoutedPricingIdentity(
					readProviderExecutionIdentity(execution),
					input.routedModel,
				)
			: null;
	const usage = {
		inputTokens: request.inputTokens,
		outputTokens: request.outputTokens,
		cacheReadTokens: Math.min(
			request.cachedInputTokens ?? 0,
			request.inputTokens,
		),
		cacheWriteTokens: request.cacheWriteTokens ?? 0,
	};
	const price = await priceProviderUsage(
		input.env,
		{
			provider: execution.provider,
			modelId: routed?.modelId ?? execution.requestModel,
			deploymentScope: routed?.deploymentScope ?? execution.deploymentScope,
			occurredAt: new Date().toISOString(),
		},
		usage,
	);
	if (price.costUsd === null) return { reported: false };
	return (await walletRpc(input.env).wallet(
		request.organizationId,
		"report-hold",
		{
			holdId: execution.billingReservationId,
			providerCostMicros: Math.round(price.costUsd * 1_000_000),
			usage,
		},
	)) as WalletReportHoldResult;
}
