import type { z } from "zod";
import { RunnerSubscriptionUsageSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { BudgetSnapshot, RoutingPolicy } from "./lane-routing";

type AttemptPricing = NonNullable<RoutingPolicy["attemptPricing"]>[string];
type SubscriptionPricing = Extract<
	AttemptPricing,
	{ basis: "subscription_share" }
>;
export type SubscriptionUsage = z.infer<typeof RunnerSubscriptionUsageSchema>;

export function attemptPricing(
	policy: RoutingPolicy,
	executor: string,
	provider: string,
): AttemptPricing | undefined {
	return (
		policy.attemptPricing?.[`${executor}/${provider}`] ??
		policy.attemptPricing?.[executor]
	);
}

export function measureSubscriptionUsage(
	price: SubscriptionPricing,
	before: BudgetSnapshot | undefined,
	after: BudgetSnapshot | undefined,
	startedAt: number,
	finishedAt: number,
	maxAgeMs: number,
): SubscriptionUsage | undefined {
	if (
		before?.source !== "native" ||
		after?.source !== "native" ||
		before.plan !== after.plan ||
		before.observedAt > startedAt ||
		startedAt - before.observedAt > maxAgeMs ||
		after.observedAt < startedAt ||
		Math.abs(after.observedAt - finishedAt) > maxAgeMs
	)
		return undefined;
	const windows = (reading: BudgetSnapshot) => {
		const eligible =
			reading.windows?.filter((window) =>
				price.window
					? window.name === price.window
					: window.resetAt && window.usedPercent !== undefined,
			) ?? [];
		if (price.window || eligible.length <= 1) return eligible;
		const preferredPattern =
			price.windowMinutes >= 1440
				? /(?:week|7d|secondary)/i
				: price.windowMinutes <= 360
					? /(?:5h|hour|primary)/i
					: null;
		if (!preferredPattern) return eligible;
		const narrowed = eligible.filter((window) =>
			preferredPattern.test(window.name),
		);
		return narrowed.length === 1 ? narrowed : eligible;
	};
	const initial = windows(before);
	const final = windows(after);
	if (initial.length !== 1 || final.length !== 1) return undefined;
	const [from] = initial;
	const [to] = final;
	if (!from || !to || from.name !== to.name || from.resetAt !== to.resetAt)
		return undefined;
	return RunnerSubscriptionUsageSchema.safeParse({
		window: from.name,
		windowMinutes: price.windowMinutes,
		monthlyPriceUsd: price.monthlyPriceUsd,
		resetAt: from.resetAt,
		before: from.usedPercent,
		after: to.usedPercent,
		beforeAt: before.observedAt,
		afterAt: after.observedAt,
	}).data;
}
