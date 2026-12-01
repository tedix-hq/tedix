import {
	LaneTelemetryInputSchema,
	RunnerSubscriptionUsageSchema,
} from "@tedix/api-contract/schemas/work-agent-sessions";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { listEffectiveProviderModelRates } from "@tedix/db/queries/billing/provider-model-rates";
import type { VerifiedExternalAgent } from "../rpc/routers/work-items-principal";
import type { BaseContext } from "../rpc/orpc";
import { resolveFleetAuthorityDb } from "../lib/fleet-authority";
import { estimateLaneUsage } from "./lane-telemetry";

export async function attemptRunnerMetrics(
	context: BaseContext,
	session: VerifiedExternalAgent | null,
	metadata: Record<string, JsonValue>,
): Promise<Record<string, JsonValue>> {
	const parsed = LaneTelemetryInputSchema.safeParse(metadata.runnerTelemetry);
	const telemetry = parsed.success ? parsed.data : null;
	const routing = record(metadata.routing);
	const usage =
		telemetry?.usage ??
		LaneTelemetryInputSchema.shape.usage.safeParse(metadata.usage).data ??
		null;
	const subscription =
		metadata.runnerCostBasis === "subscription_share"
			? RunnerSubscriptionUsageSchema.safeParse(metadata.runnerSubscription)
					.data
			: undefined;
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
		metadata.runnerCostBasis !== "subscription_share" &&
		telemetry?.usage &&
		telemetry.provider &&
		telemetry.rateScope
	) {
		try {
			const rates = await listEffectiveProviderModelRates(
				resolveFleetAuthorityDb(context.env),
				{
					provider: telemetry.provider,
					deploymentScope: telemetry.rateScope,
					occurredAt: telemetry.finishedAt ?? new Date().toISOString(),
				},
			);
			const priced = estimateLaneUsage(telemetry, rates);
			estimatedCostUsd = priced.costUsd;
			rateVersionIds = priced.rateVersionIds;
			if (estimatedCostUsd !== null) costBasis = "metered_rate";
		} catch {
			// Missing rate authority must not prevent settlement or invent zero spend.
		}
	}
	return {
		harness: session?.harness ?? telemetry?.executor ?? null,
		tool:
			text(routing.executor) ?? telemetry?.executor ?? session?.harness ?? null,
		modelId:
			telemetry?.model ??
			text(routing.model) ??
			session?.modelId ??
			text(routing.configuredModel),
		effort: telemetry?.reasoningEffort ?? text(routing.effort),
		modelVersion:
			(telemetry?.model ?? text(routing.model) ?? session?.modelId) ===
			session?.modelId
				? (session?.modelVersion ?? null)
				: null,
		usage,
		tokensIn: usage?.input ?? null,
		tokensOut: usage?.output ?? null,
		costBasis,
		estimatedCostUsd,
		rateVersionIds,
		subscription: subscription ?? null,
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
