import type {
	DispatcherHealthReport,
	ReportedProviderStatus,
} from "@tedix/api-contract/schemas/dispatcher-health";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerPlanUsage } from "@tedix/api-contract/schemas/runner-plan-usage";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { WEEK_HOURS } from "@tedix/api-contract/utils/weekly-pacing";

export const HOUR_MS = 3_600_000;

type WeeklyUsage = { used: number; reset: number | null };
type Subscription = {
	id: string;
	name: string;
	vendor?: string;
	executor?: string;
	usage?: WeeklyUsage;
	pace?: NonNullable<ReportedProviderStatus["pace"]>;
	interactivePercent?: number;
};

function weeklyReading(
	provider: ReportedProviderStatus,
	plan: RunnerPlanUsage | undefined,
	now: number,
): WeeklyUsage | undefined {
	const pace = provider.pace;
	const paceReset = pace?.resetsAt ? Date.parse(pace.resetsAt) : null;
	const windows = (plan?.windows ?? []).filter(
		(window) =>
			window.usedPercent !== undefined &&
			(window.resetAt === undefined || window.resetAt > now) &&
			(window.durationMinutes !== undefined
				? window.durationMinutes === WEEK_HOURS * 60
				: /\b(?:weekly|7[- ]?day)\b/i.test(window.name.replaceAll("_", " "))),
	);
	if (pace && (paceReset === null || paceReset > now)) {
		const measured = windows.find(
			(window) =>
				window.resetAt === paceReset &&
				// Multiple weekly windows can share a reset. Match the pace reading.
				Math.round(window.usedPercent! * 10) / 10 === pace.usedPercent,
		);
		return {
			used: measured?.usedPercent ?? pace.usedPercent,
			reset: paceReset,
		};
	}
	// The provider's summary can be from a short window. Only use confirmed
	// weekly windows when the runner has no active pacing reading (e.g. at 0%).
	const week = windows.sort((a, b) => b.usedPercent! - a.usedPercent!)[0];
	return week && { used: week.usedPercent!, reset: week.resetAt ?? null };
}

export function subscriptionReadings(
	policy: OrganizationRunnerPolicy,
	reports: readonly DispatcherHealthReport[],
	now: number,
) {
	const providers = effectiveProviders(policy);
	const rows = new Map<string, Subscription>();
	for (const [id, provider] of Object.entries(providers)) {
		if (provider.kind !== "subscription") continue;
		rows.set(id, {
			id,
			name: id === "codex" ? "ChatGPT" : provider.name,
			vendor: provider.vendor,
		});
	}

	for (const report of [...reports].sort(
		(a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
	)) {
		if (!report.running || report.stale) continue;
		for (const provider of report.duty?.providers ?? []) {
			const configured = providers[provider.id];
			if (
				configured?.kind !== "subscription" &&
				provider.kind !== "subscription" &&
				!provider.pace
			)
				continue;
			const executor = provider.executor;
			// Native Claude reports under the Claude plan ID but routes using
			// its executor key. Hosted Claude uses the provider key.
			const id =
				provider.id === "claudeAgent" && executor === "claude-code"
					? executor
					: provider.id;
			const row = rows.get(id);
			if (row?.usage) continue;
			const plan =
				provider.planUsage ??
				(executor && (executor === id || executor === configured?.executor)
					? report.duty?.planUsage?.[executor]
					: undefined);
			const usage = weeklyReading(provider, plan, now);
			rows.set(id, {
				id,
				name:
					row?.name ?? (id === "claude-code" ? "Claude Code" : provider.name),
				vendor: row?.vendor ?? configured?.vendor,
				executor,
				usage,
				pace:
					provider.pace?.resetsAt && Date.parse(provider.pace.resetsAt) <= now
						? undefined
						: (provider.pace ?? undefined),
				interactivePercent: (
					provider.subscriptionUse ?? provider.pace?.subscriptionUse
				)?.interactivePercent,
			});
		}
	}
	return [...rows.values()];
}
