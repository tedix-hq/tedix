import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import type { RecordProviderKeyUsageInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { DbQueryClient } from "@tedix/db/query-client";
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
import {
	insertCallCosts,
	PROVIDER_KEY_USAGE_ESTIMATE,
	reconcileProviderKeyCallCostEstimate,
} from "@tedix/db/queries/tedi-usage";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import { priceOwnKeyUsage } from "./provider-model-pricing";

export const PROVIDER_KEY_USAGE_GATEWAY_ID = "provider-key";

export async function clearProviderKeyUsageEstimate(
	db: DbQueryClient,
	request: Pick<RecordProviderKeyUsageInput, "organizationId" | "executionId">,
): Promise<void> {
	await reconcileProviderKeyCallCostEstimate(db, request);
}

/**
 * Record tokens from direct calls that an organization's Azure or Workers AI
 * key paid. Use the governed rate for the admitted account, else Tedix's
 * governed rate for the same vendor model. The execution deduplicates reports
 * and attributes spend to the key's monthly limit.
 */
export async function recordProviderKeyUsage(input: {
	db: DbQueryClient;
	env: FleetAuthorityEnv & {
		D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
	};
	request: RecordProviderKeyUsageInput;
	/** Auxiliary calls write a priced estimate before dispatch, then reconcile in place. */
	phase?: "estimate" | "reconcile";
	now?: Date;
}): Promise<{ recorded: boolean }> {
	const { request, phase } = input;
	const [execution] = await getProviderExecutionsByIds(input.db, [
		request.executionId,
	]);
	if (
		!execution ||
		execution.organizationId !== request.organizationId ||
		(execution.provider !== "workers-ai" &&
			!(
				execution.provider === "azure-openai" &&
				execution.transportKind === "direct-https" &&
				execution.providerKeyId
			)) ||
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
	const occurredAt = (input.now ?? new Date()).toISOString();
	const price = await priceOwnKeyUsage(
		input.env,
		{
			provider: execution.provider,
			modelId: execution.requestModel,
			deploymentScope: execution.deploymentScope,
			occurredAt,
		},
		tokens,
	);
	if (phase && price.costUsd === null) return { recorded: false };
	const actual = {
		...tokens,
		totalTokens: tokens.inputTokens + tokens.outputTokens,
		estimatedCostUsd: price.costUsd,
		rateVersionId: price.rateVersionId,
		callDurationMs: request.callDurationMs ?? null,
	};
	if (phase === "reconcile") {
		const updated = await reconcileProviderKeyCallCostEstimate(input.db, {
			organizationId: request.organizationId,
			executionId: request.executionId,
			actual,
		});
		emitCallCostDataPoints(
			input.env.D1_REQUESTS,
			updated.map(callCostAnalyticsEvent),
		);
		return { recorded: updated.length > 0 };
	}
	const row: NewTediCallCost = {
		id: crypto.randomUUID(),
		orgId: execution.organizationId,
		tediId: execution.tediId,
		gatewayLogId: `provider-key:${execution.id}`,
		gatewayId: PROVIDER_KEY_USAGE_GATEWAY_ID,
		snapshotAt: occurredAt,
		model: execution.requestModel,
		provider: execution.provider,
		providerResource: execution.providerResource,
		providerBaseUrl: execution.providerOrigin,
		deployment: execution.deployment,
		runId: execution.runId,
		workItemId: execution.workItemId,
		sessionType: execution.tediId ? "tedi" : "kernel",
		source: `provider-key:${execution.provider}`,
		...actual,
		executionId: execution.id,
		embeddedAttribution: execution.embeddedAttribution,
		costBasis: price.costUsd === null ? "unknown" : "governed_estimate",
		costReason:
			phase === "estimate" ? PROVIDER_KEY_USAGE_ESTIMATE : price.reason,
		sessionCount: 1,
		success: true,
		cached: false,
		dataQuality: price.costUsd === null ? "quarantined_no_pricing" : "ok",
	};
	const inserted = await insertCallCosts(input.db, [row]);
	if (phase !== "estimate")
		emitCallCostDataPoints(
			input.env.D1_REQUESTS,
			inserted.map(callCostAnalyticsEvent),
		);
	return { recorded: inserted.length > 0 };
}
