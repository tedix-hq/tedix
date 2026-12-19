import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import type { ProviderTokenUsage } from "@tedix/db/utils/model-pricing";

/** Source of usage rows for calls sent on an organization's own provider key. */
export const TENANT_PAID_USAGE_SOURCE = "tenant-route";

/** Token counts from an OpenAI Chat Completions body; absent counts stay null. */
export function chatCompletionUsage(body: unknown): ProviderTokenUsage | null {
	const usage =
		body && typeof body === "object"
			? (body as { usage?: unknown }).usage
			: undefined;
	if (!usage || typeof usage !== "object") return null;
	const u = usage as Record<string, unknown>;
	const count = (value: unknown): number | null =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0
			? value
			: null;
	const inputTokens = count(u.prompt_tokens);
	const outputTokens = count(u.completion_tokens);
	if (inputTokens === null && outputTokens === null) return null;
	const details = u.prompt_tokens_details as
		| Record<string, unknown>
		| undefined;
	return {
		inputTokens,
		outputTokens,
		cacheReadTokens:
			count(details?.cached_tokens) ?? (inputTokens !== null ? 0 : null),
		cacheWriteTokens: inputTokens !== null ? 0 : null,
	};
}

/**
 * The usage row for one call the organization paid on its own key. It costs
 * Tedix nothing and bills 0 credits; it carries no reservation and never
 * enters settlement. It records the estimate when one is available.
 */
export function buildTenantPaidCallRow(input: {
	organizationId: string;
	tediId: string | null;
	runId: string | null;
	workItemId: string | null;
	executionId: string;
	embeddedAttribution?: NewTediCallCost["embeddedAttribution"];
	requestModel: string;
	upstreamModelId: string;
	providerOrigin: string;
	usage: ProviderTokenUsage | null;
	estimate?: {
		costUsd: number;
		rateVersionId: string | null;
		costReason?: string;
	} | null;
	success: boolean;
	occurredAt: string;
	callDurationMs: number;
}): NewTediCallCost {
	const inputTokens = input.usage?.inputTokens ?? 0;
	const outputTokens = input.usage?.outputTokens ?? 0;
	return {
		id: crypto.randomUUID(),
		orgId: input.organizationId,
		tediId: input.tediId,
		gatewayLogId: `tenant:${input.executionId}`,
		gatewayId: "direct:tenant",
		snapshotAt: input.occurredAt,
		model: input.requestModel,
		provider: "tenant",
		providerBaseUrl: input.providerOrigin,
		deployment: input.upstreamModelId,
		runId: input.runId,
		workItemId: input.workItemId,
		billingReservationId: null,
		sessionType: input.tediId ? "tedi" : "kernel",
		source: TENANT_PAID_USAGE_SOURCE,
		inputTokens,
		outputTokens,
		cacheReadTokens: input.usage?.cacheReadTokens ?? 0,
		cacheWriteTokens: input.usage?.cacheWriteTokens ?? 0,
		totalTokens: inputTokens + outputTokens,
		estimatedCostUsd: input.estimate?.costUsd ?? 0,
		rateVersionId: input.estimate?.rateVersionId ?? null,
		executionId: input.executionId,
		...(input.embeddedAttribution
			? { embeddedAttribution: input.embeddedAttribution }
			: {}),
		callDurationMs: input.callDurationMs,
		costBasis: "governed_estimate",
		costReason:
			input.estimate?.costReason ??
			(input.estimate ? "models_dev_estimate" : "tenant_paid"),
		sessionCount: 1,
		success: input.success,
		cached: false,
		dataQuality: input.success ? "ok" : "quarantined_failed",
	};
}
