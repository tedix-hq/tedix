import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	hasRelayedAttemptCalls,
	OWN_KEY_ATTEMPT_GATEWAY_ID,
} from "@tedix/db/queries/billing/provider-key-spend";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import {
	bedrockMeterCredentials,
	loadBedrockUsageMeterPolicy,
	type BedrockMeterCredentialsEnv,
} from "../lib/bedrock-meter-config";
import type { BaseContext } from "../rpc/orpc";
import { estimateModelsDevCost } from "./models-dev-catalog";

const record = (value: JsonValue | undefined): Record<string, JsonValue> =>
	value && typeof value === "object" && !Array.isArray(value) ? value : {};
const count = (value: JsonValue | undefined) =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: 0;

/**
 * Write the ledger row of a settled runner Attempt that ran on the
 * organization's own Bedrock key: the coding agent called AWS directly, so no
 * gateway log prices it. The cost is pass-through: the published Bedrock rate
 * the Attempt's metrics already used, else the models.dev price. The row is
 * keyed by the Attempt, carries no execution (so it never charges Tedix
 * credits) and counts against the key's monthly spend limit. In metered
 * regions CloudWatch supplies the ledger usage, and the Attempt keeps its
 * own metrics for Work attribution. An Attempt whose calls went through
 * Tedix's relay already has a row per call, so none is added.
 */
export async function recordOwnKeyAttemptUsage(
	context: BaseContext,
	input: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		metadata: Record<string, JsonValue>;
		runnerMetrics: Record<string, JsonValue>;
		settledAt: string;
	},
): Promise<{ recorded: boolean }> {
	const routing = record(input.metadata.routing);
	const providerId = routing.modelProvider;
	const model = routing.model;
	if (
		typeof providerId !== "string" ||
		!providerId.startsWith("key/") ||
		typeof model !== "string"
	)
		return { recorded: false };
	const providers = await getOrganizationProviders(context.db, input.orgId);
	const key = providers[providerId]?.apiKey;
	if (key?.vendor !== "aws-bedrock" || !key.accountId || !key.region)
		return { recorded: false };
	const { accountId, region } = key;
	const usage = record(input.runnerMetrics.usage);
	const inputTokens = count(usage.input);
	const outputTokens = count(usage.output);
	if (inputTokens + outputTokens === 0) return { recorded: false };
	if (
		await hasRelayedAttemptCalls(context.db, {
			organizationId: input.orgId,
			workItemId: input.workItemId,
			attemptId: input.attemptId,
		})
	)
		return { recorded: false };
	if (bedrockMeterCredentials(context.env as BedrockMeterCredentialsEnv)) {
		const policy = await loadBedrockUsageMeterPolicy(context.db);
		if (
			policy?.accounts.some(
				(account) =>
					account.accountId === accountId &&
					account.organizationId === input.orgId &&
					account.regions.includes(region),
			)
		)
			return { recorded: false };
	}
	const tokens = {
		inputTokens,
		outputTokens,
		cacheReadTokens: Math.min(count(usage.cached), inputTokens),
		cacheWriteTokens: Math.min(
			count(input.runnerMetrics.cacheWriteTokens),
			inputTokens,
		),
	};
	const providerOrigin = `https://bedrock-runtime.${region}.amazonaws.com`;
	const metered =
		input.runnerMetrics.costBasis === "metered_rate" &&
		typeof input.runnerMetrics.estimatedCostUsd === "number"
			? {
					costUsd: input.runnerMetrics.estimatedCostUsd,
					rateVersionId: Array.isArray(input.runnerMetrics.rateVersionIds)
						? (input.runnerMetrics.rateVersionIds.find(
								(id): id is string => typeof id === "string",
							) ?? null)
						: null,
					reason: null as string | null,
				}
			: null;
	const estimate = metered
		? null
		: await estimateModelsDevCost(
				context.db,
				{ providerOrigin, modelId: model },
				tokens,
			).catch(() => null);
	const price = metered ??
		(estimate && { ...estimate, reason: "models_dev_estimate" }) ?? {
			costUsd: null,
			rateVersionId: null,
			reason: "missing_rate",
		};
	const row: NewTediCallCost = {
		id: crypto.randomUUID(),
		orgId: input.orgId,
		tediId: null,
		gatewayLogId: `${OWN_KEY_ATTEMPT_GATEWAY_ID}:${input.attemptId}`,
		gatewayId: OWN_KEY_ATTEMPT_GATEWAY_ID,
		snapshotAt: input.settledAt,
		model,
		provider: "aws-bedrock",
		providerResource: accountId,
		providerBaseUrl: providerOrigin,
		deployment: region,
		runId: null,
		workItemId: input.workItemId,
		sessionType: "kernel",
		source: `${providerId}:runner`,
		...tokens,
		totalTokens: tokens.inputTokens + tokens.outputTokens,
		estimatedCostUsd: price.costUsd,
		executionId: null,
		rateVersionId: price.rateVersionId,
		costBasis: price.costUsd === null ? "unknown" : "governed_estimate",
		costReason: price.reason,
		sessionCount: 1,
		success: true,
		cached: false,
		dataQuality: price.costUsd === null ? "quarantined_no_pricing" : "ok",
	};
	const inserted = await insertCallCosts(context.db, [row]);
	emitCallCostDataPoints(
		(
			context.env as {
				D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
			}
		).D1_REQUESTS,
		inserted.map(callCostAnalyticsEvent),
	);
	return { recorded: inserted.length > 0 };
}
