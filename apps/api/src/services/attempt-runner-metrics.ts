import { isMeteredThreadHostProvider } from "@tedix/api-contract/schemas/runner-policy";
import { RunnerPlanUsageSchema } from "@tedix/api-contract/schemas/runner-plan-usage";
import {
	LaneTelemetryInputSchema,
	RunnerSubscriptionUsageSchema,
} from "@tedix/api-contract/schemas/work-agent-sessions";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { VerifiedExternalAgent } from "../rpc/routers/work-items-principal";
import type { BaseContext } from "../rpc/orpc";
import {
	priceLaneTelemetryUsage,
	resolveOrganizationAttemptPricing,
} from "./lane-telemetry";

export async function attemptRunnerMetrics(
	context: BaseContext,
	session: VerifiedExternalAgent | null,
	metadata: Record<string, JsonValue>,
	organizationId: string | null | undefined = context.organizationId,
): Promise<Record<string, JsonValue>> {
	const parsed = LaneTelemetryInputSchema.safeParse(metadata.runnerTelemetry);
	const telemetry = parsed.success ? parsed.data : null;
	const rawTelemetry = record(metadata.runnerTelemetry);
	const routing = record(metadata.routing);
	const usage =
		telemetry?.usage ??
		LaneTelemetryInputSchema.shape.usage.safeParse(
			metadata.usage ?? rawTelemetry.usage,
		).data ??
		null;
	const tools =
		telemetry?.tools ??
		LaneTelemetryInputSchema.shape.tools.safeParse(rawTelemetry.tools).data ??
		null;
	const cacheWriteTokens = telemetry?.usageSamples?.length
		? telemetry.usageSamples.reduce((sum, sample) => sum + sample.cacheWrite, 0)
		: usage
			? 0
			: null;
	const modelId =
		telemetry?.model ??
		text(routing.model) ??
		session?.modelId ??
		text(routing.configuredModel);
	const provider = telemetry?.provider ?? text(routing.modelProvider) ?? null;
	const executors = [
		text(routing.executor),
		telemetry?.executor,
		session?.harness,
	];
	const subscriptionCandidate = RunnerSubscriptionUsageSchema.safeParse(
		metadata.runnerSubscription,
	).data;
	const meteredHost = executors.some((executor) =>
		isMeteredThreadHostProvider(executor, provider),
	);
	let costBasisHint: "metered_rate" | "subscription_share" | undefined;
	if (meteredHost || metadata.runnerCostBasis === "metered_rate")
		costBasisHint = "metered_rate";
	else if (metadata.runnerCostBasis === "subscription_share")
		costBasisHint = "subscription_share";
	if (!costBasisHint && subscriptionCandidate && provider) {
		const orgPricing = await resolveOrganizationAttemptPricing(
			context,
			organizationId,
			executors,
			provider,
			modelId,
		);
		costBasisHint = orgPricing?.basis;
	}
	const subscription =
		costBasisHint === "subscription_share" ? subscriptionCandidate : undefined;
	let estimatedCostUsd: number | null = null;
	let rateVersionIds: string[] = [];
	let costBasis: "subscription_share" | "metered_rate" | "unknown" = "unknown";
	if (subscription && subscription.after > subscription.before) {
		const { before, after, windowMinutes, monthlyPriceUsd } = subscription;
		estimatedCostUsd =
			((after - before) / 100) *
			monthlyPriceUsd *
			(windowMinutes / (30 * 24 * 60));
		costBasis = "subscription_share";
	} else if (
		!meteredHost &&
		metadata.runnerCostBasis === "subscription_share" &&
		typeof metadata.runnerCostMicros === "number" &&
		Number.isSafeInteger(metadata.runnerCostMicros) &&
		metadata.runnerCostMicros >= 0
	) {
		estimatedCostUsd = metadata.runnerCostMicros / 1_000_000;
		costBasis = "subscription_share";
	} else if (usage && usage.input + usage.output > 0 && provider) {
		const priced = await priceLaneTelemetryUsage(context, {
			organizationId,
			telemetry: {
				model: modelId,
				provider,
				usage,
				usageSamples: telemetry?.usageSamples,
				rateScope:
					telemetry?.rateScope ?? text(rawTelemetry.rateScope) ?? undefined,
			},
			executors,
			allowBaseTierFallback: true,
			occurredAt:
				telemetry?.finishedAt ??
				text(rawTelemetry.finishedAt) ??
				new Date().toISOString(),
			costBasisHint:
				costBasisHint === "subscription_share" ? "metered_rate" : costBasisHint,
		});
		estimatedCostUsd = priced.costUsd;
		rateVersionIds = priced.rateVersionIds;
		if (estimatedCostUsd !== null) costBasis = "metered_rate";
	}
	return {
		harness: session?.harness ?? telemetry?.executor ?? null,
		tool:
			text(routing.executor) ?? telemetry?.executor ?? session?.harness ?? null,
		modelId,
		effort: telemetry?.reasoningEffort ?? text(routing.effort),
		modelVersion:
			(telemetry?.model ?? text(routing.model) ?? session?.modelId) ===
			session?.modelId
				? (session?.modelVersion ?? null)
				: null,
		usage,
		tokensIn: usage?.input ?? null,
		tokensOut: usage?.output ?? null,
		cachedTokens: usage?.cached ?? null,
		reasoningTokens: usage?.reasoning ?? null,
		cacheWriteTokens,
		tools,
		costBasis,
		estimatedCostUsd,
		rateVersionIds,
		subscription: subscription ?? null,
		planUsageAtStart:
			RunnerPlanUsageSchema.safeParse(metadata.runnerPlanUsageAtStart).data ??
			null,
		changes: metadata.runnerChanges ?? null,
	};
}

function record(value: JsonValue | undefined): Record<string, JsonValue> {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: {};
}

function text(value: JsonValue | undefined): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}
