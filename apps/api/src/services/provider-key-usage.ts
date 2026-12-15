import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import type { RecordProviderKeyUsageInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { DbQueryClient } from "@tedix/db/query-client";
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
import {
	insertCallCosts,
	PROVIDER_KEY_USAGE_ESTIMATE,
	reconcileProviderKeyCallCostEstimate,
} from "@tedix/db/queries/tedi-usage";
import type { NewTediCallCost } from "@tedix/db/schema/tedis";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import { createProviderUsagePricer } from "./provider-model-pricing";

export const PROVIDER_KEY_USAGE_GATEWAY_ID = "provider-key";

export async function clearProviderKeyUsageEstimate(
	db: DbQueryClient,
	request: Pick<RecordProviderKeyUsageInput, "organizationId" | "executionId">,
): Promise<void> {
	await reconcileProviderKeyCallCostEstimate(db, request);
}

/**
 * Write the cost row of one call an organization's own Workers AI key paid.
 * That call goes to Cloudflare directly, so no gateway log prices it: the
 * sending Worker reports the tokens the response carried. Tedix's own Workers
 * AI rate prices them (Cloudflare's list price does not depend on the
 * account). The row is keyed by the execution, so a replayed report writes
 * nothing, and it counts against the provider's monthly spend limit.
 */
export async function recordProviderKeyUsage(input: {
	db: DbQueryClient;
	env: FleetAuthorityEnv & {
		AI_GATEWAY_ACCOUNT_ID?: string;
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
		provider: "workers-ai",
		providerResource: execution.providerResource,
		providerBaseUrl: execution.providerOrigin,
		deployment: null,
		runId: execution.runId,
		workItemId: execution.workItemId,
		sessionType: execution.tediId ? "tedi" : "kernel",
		source: "provider-key:workers-ai",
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
