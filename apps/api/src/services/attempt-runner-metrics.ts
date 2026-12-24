import { isMeteredT3Provider } from "@tedix/api-contract/schemas/runner-routing";
import { RunnerPlanUsageSchema } from "@tedix/api-contract/schemas/runner-plan-usage";
import {
	LaneTelemetryInputSchema,
	RunnerSubscriptionUsageSchema,
} from "@tedix/api-contract/schemas/work-agent-sessions";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { VerifiedExternalAgent } from "../rpc/routers/work-items-external-agent-session";
import * as z from "zod";
import type { BaseContext } from "../rpc/orpc";
import {
	priceLaneTelemetryUsage,
	providerFromRunnerModel,
	resolveOrganizationAttemptPricing,
} from "./lane-telemetry";

export function usageFromRunnerSamples(
	samples: z.infer<typeof LaneTelemetryInputSchema>["usageSamples"],
) {
	if (!samples?.length) return null;
	const usage = { input: 0, output: 0, cached: 0, reasoning: 0 };
	for (const sample of samples) {
		if (
			sample.cached + sample.cacheWrite > sample.input ||
			sample.reasoning > sample.output
		)
			return null;
		for (const key of ["input", "output", "cached", "reasoning"] as const)
			usage[key] += sample[key];
	}
	return Number.isSafeInteger(usage.input + usage.output) &&
		usage.input + usage.output > 0
		? usage
		: null;
}

export async function attemptRunnerMetrics(
	context: BaseContext,
	session: VerifiedExternalAgent | null,
	metadata: Record<string, JsonValue>,
	organizationId: string | null | undefined = context.organizationId,
): Promise<Record<string, JsonValue>> {
	const parsed = LaneTelemetryInputSchema.safeParse(metadata.runnerTelemetry);
	const telemetry = parsed.success
		? parsed.data
		: // A missing key (e.g. provider) rejects the strict schema; keep the
			// fields that did validate so pricing can still recover them.
			(z
				.object(LaneTelemetryInputSchema.shape)
				.partial()
				.safeParse(metadata.runnerTelemetry).data ?? null);
	const rawTelemetry = record(metadata.runnerTelemetry);
	const priorMetrics = record(metadata.runnerMetrics);
	const routing = record(metadata.routing);
	const usage =
		telemetry?.usage ??
		LaneTelemetryInputSchema.shape.usage.safeParse(
			metadata.usage ?? rawTelemetry.usage,
		).data ??
		usageFromRunnerSamples(telemetry?.usageSamples) ??
		LaneTelemetryInputSchema.shape.usage.safeParse(priorMetrics.usage).data ??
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
		text(priorMetrics.modelId) ??
		text(priorMetrics.model) ??
		text(routing.model) ??
		session?.modelId ??
		text(routing.configuredModel);
	const provider =
		telemetry?.provider ??
		text(routing.modelProvider) ??
		providerFromRunnerModel(modelId);
	const executors = [
		text(routing.executor),
		telemetry?.executor,
		session?.harness,
	];
	const subscriptionCandidate = RunnerSubscriptionUsageSchema.safeParse(
		metadata.runnerSubscription,
	).data;
	const meteredHost = executors.some((executor) =>
		isMeteredT3Provider(executor, provider),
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
	let costReason: string | null = usage ? "missing_model_or_provider" : null;
	let costTypeSegments: Awaited<
		ReturnType<typeof priceLaneTelemetryUsage>
	>["costTypeSegments"] = null;
	let rateVersionIds: string[] = [];
	let costBasis: "subscription_share" | "metered_rate" | "unknown" = "unknown";
	if (costBasisHint === "subscription_share") {
		costBasis = "subscription_share";
		const reported = metadata.runnerCostMicros;
		if (
			typeof reported === "number" &&
			Number.isSafeInteger(reported) &&
			reported >= 0
		)
			estimatedCostUsd = reported / 1_000_000;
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
			costBasisHint,
		});
		estimatedCostUsd = priced.costUsd;
		costReason = priced.costReason;
		costTypeSegments = priced.costTypeSegments;
		rateVersionIds = priced.rateVersionIds;
		if (estimatedCostUsd !== null) costBasis = "metered_rate";
	}
	return {
		harness:
			session?.harness ??
			telemetry?.executor ??
			text(priorMetrics.harness) ??
			text(routing.executor) ??
			null,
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
		costReason,
		// Distinguish tier-safe estimates from older T3 turn-based prices.
		...(executors.includes("t3") &&
			costBasis === "metered_rate" && {
				pricingVersion: 2,
			}),
		estimatedCostUsd,
		costTypeSegments,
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
