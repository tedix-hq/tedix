import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import type { RecordProviderKeyUsageInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { DbClient } from "@tedix/db/client";
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import type { NewTediCallCost } from "@tedix/db/schema/tedis";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import { createProviderUsagePricer } from "./provider-model-pricing";

export const PROVIDER_KEY_USAGE_GATEWAY_ID = "provider-key";

/**
 * Write the cost row of one call an organization's own Workers AI key paid.
 * That call goes to Cloudflare directly, so no gateway log prices it: the
 * sending Worker reports the tokens the response carried. Tedix's own Workers
 * AI rate prices them (Cloudflare's list price does not depend on the
 * account). The row is keyed by the execution, so a replayed report writes
 * nothing, and it counts against the provider's monthly spend limit.
 */
export async function recordProviderKeyUsage(input: {
	db: DbClient;
	env: FleetAuthorityEnv & {
		AI_GATEWAY_ACCOUNT_ID?: string;
		D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
	};
	request: RecordProviderKeyUsageInput;
	now?: Date;
}): Promise<{ recorded: boolean }> {
	const { request } = input;
	const [execution] = await getProviderExecutionsByIds(input.db, [
		request.executionId,
	]);
	if (
		!execution ||
		execution.organizationId !== request.organizationId ||
		execution.provider !== "workers-ai" ||
		execution.settlementMode !== "external" ||
		!execution.providerResource
	)
		return { recorded: false };
	const cached = Math.min(request.cachedInputTokens ?? 0, request.inputTokens);
	const tokens = {
		inputTokens: request.inputTokens,
		outputTokens: request.outputTokens,
		cacheReadTokens: cached,
		cacheWriteTokens: 0,
	};
	const referenceAccount = input.env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const occurredAt = (input.now ?? new Date()).toISOString();
	const price = referenceAccount
		? await createProviderUsagePricer(input.env)(
				{
					provider: "workers-ai",
					modelId: execution.requestModel,
					deploymentScope: JSON.stringify(["workers-ai", referenceAccount]),
					occurredAt,
				},
				tokens,
			)
		: {
				costUsd: null,
				rateVersionId: null,
				reason: "missing_rate" as string | null,
			};
	const row: NewTediCallCost = {
		id: crypto.randomUUID(),
		orgId: execution.organizationId,
		tediId: execution.tediId,
		gatewayLogId: `provider-key:${execution.id}`,
		gatewayId: PROVIDER_KEY_USAGE_GATEWAY_ID,
		snapshotAt: occurredAt,
		model: execution.requestModel,
		provider: "workers-ai",
		providerResource: execution.providerResource,
		providerBaseUrl: execution.providerOrigin,
		deployment: null,
		runId: execution.runId,
		workItemId: execution.workItemId,
		sessionType: execution.tediId ? "tedi" : "kernel",
		source: "provider-key:workers-ai",
		inputTokens: tokens.inputTokens,
		outputTokens: tokens.outputTokens,
		cacheReadTokens: tokens.cacheReadTokens,
		cacheWriteTokens: 0,
		totalTokens: tokens.inputTokens + tokens.outputTokens,
		estimatedCostUsd: price.costUsd,
		executionId: execution.id,
		embeddedAttribution: execution.embeddedAttribution,
		callDurationMs: request.callDurationMs ?? null,
		rateVersionId: price.rateVersionId,
		costBasis: price.costUsd === null ? "unknown" : "governed_estimate",
		costReason: price.costUsd === null ? price.reason : null,
		sessionCount: 1,
		success: true,
		cached: false,
		dataQuality: price.costUsd === null ? "quarantined_no_pricing" : "ok",
	};
	const inserted = await insertCallCosts(input.db, [row]);
	emitCallCostDataPoints(
		input.env.D1_REQUESTS,
		inserted.map(callCostAnalyticsEvent),
	);
	return { recorded: inserted.length > 0 };
}
