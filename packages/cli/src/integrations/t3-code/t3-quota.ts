import { z } from "zod";
import { windowAppliesToModel } from "../../allowance-window-forecast";
import { quotaSnapshot } from "../../native-plan-limits";
import { withPreviousUsage } from "../../scheduler-usage";
import type { BudgetSnapshot } from "../../scheduler-budget";
import type { T3Config, T3ThreadState } from "./t3-schemas";

export const usageWindow = z.object({
	usedPercent: z.number().min(0).max(100),
	label: z.string().optional(),
	name: z.string().optional(),
	resetsAt: z.string().nullish(),
	windowDurationMins: z.number().int().positive().optional(),
	modelIds: z.array(z.string()).optional(),
	providerIds: z.array(z.string()).optional(),
});

export function t3Headroom(
	provider: T3Config["providers"][number] | undefined,
	model: string,
	now: number,
	maxAgeMs: number,
) {
	const usage = provider?.usageLimits;
	if (!provider || !usage) return undefined;
	const checkedAt = Date.parse(usage.checkedAt);
	if (!Number.isFinite(checkedAt) || checkedAt > now) return undefined;
	if (usage.zeroSpendCap && now - checkedAt <= maxAgeMs) return 0;
	const active = usage.windows.filter((window) => {
		const reset = Date.parse(window.resetsAt ?? "");
		return (
			(!window.modelIds || window.modelIds.includes(model)) &&
			windowAppliesToModel(window.label ?? window.name ?? "", model) &&
			(!window.providerIds ||
				window.providerIds.includes(provider.instanceId)) &&
			(Number.isFinite(reset) ? reset > now : now - checkedAt <= maxAgeMs)
		);
	});
	if (!active.length) return undefined;
	return Math.min(...active.map(({ usedPercent }) => 100 - usedPercent));
}

export function t3Liveness(state: T3ThreadState, runId: string) {
	const items = state.turnItems?.filter((item) => item.runId === runId);
	return {
		progress: JSON.stringify([
			state.thread.status,
			state.messages.filter((message) => message.runId === runId),
			state.providerTurns,
			items,
		]),
		// Older projections lack lifecycle status for tool items. A tool with
		// unknown status is still potentially running.
		busy:
			state.thread.activeRunId !== runId ||
			state.thread.status !== "running" ||
			state.thread.pendingRequestCount > 0 ||
			!items ||
			items.some(
				(item) =>
					![
						"message",
						"assistant_message",
						"user_message",
						"reasoning",
						"plan",
					].includes(item.type) &&
					!["completed", "failed", "cancelled", "interrupted"].includes(
						item.status ?? "",
					),
			),
	};
}

const quotaHistory = new Map<string, BudgetSnapshot>();

export function t3Quota(
	provider: T3Config["providers"][number],
	model?: string,
) {
	const usage = provider.usageLimits;
	if (!usage) return undefined;
	const reporting = model === undefined;
	const reading = quotaSnapshot(
		"t3",
		Date.parse(usage.checkedAt),
		usage.windows
			.filter(
				(window) =>
					(reporting ||
						((!window.modelIds || window.modelIds.includes(model)) &&
							windowAppliesToModel(
								window.label ?? window.name ?? "",
								model,
							))) &&
					(!window.providerIds ||
						window.providerIds.includes(provider.instanceId)),
			)
			.map((window) => {
				const resetAt = Date.parse(window.resetsAt ?? "");
				return {
					name:
						reporting && window.modelIds?.length
							? `${window.label ?? window.name ?? "Usage"} · ${window.modelIds.join(", ")}`
							: (window.label ?? window.name ?? "Usage"),
					usedPercent: window.usedPercent,
					resetAt: Number.isFinite(resetAt) ? resetAt : undefined,
					durationMinutes: window.windowDurationMins,
				};
			}),
		reporting ? undefined : provider.auth?.label,
	);
	if (!reading) return undefined;
	const key = JSON.stringify([provider.instanceId, model]);
	const prior = quotaHistory.get(key);
	if (prior && prior.observedAt >= reading.observedAt) return prior;
	const snapshot = withPreviousUsage(reading, prior);
	quotaHistory.delete(key);
	if (quotaHistory.size >= 256)
		quotaHistory.delete(quotaHistory.keys().next().value!);
	quotaHistory.set(key, snapshot);
	return snapshot;
}

export function t3Idle(thread: T3ThreadState["thread"]) {
	return (
		!thread.activeRunId &&
		[
			"idle",
			"completed",
			"interrupted",
			"failed",
			"cancelled",
			"rolled_back",
		].includes(thread.status)
	);
}
