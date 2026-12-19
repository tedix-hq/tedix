import type { HomeRunTrace } from "@tedix/api-contract/schemas/kernel-run-trace";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";

/**
 * Audit lookup window for a Home run and its children. Stored timestamps are
 * not caller input: unparseable rows are skipped and an end before its start
 * (an unfinished child whose end defaults to a slightly skewed assembledAt) is
 * clamped to the start. Returns null when no row has a usable start.
 */
export function homeRunAuditTimeBounds(
	runs: Pick<KernelRuntimeRun, "createdAt" | "completedAt">[],
	assembledAt: string,
): { from: Date; to: Date } | null {
	const assembledMs = Date.parse(assembledAt);
	const spans = runs.flatMap((run) => {
		const start = Date.parse(run.createdAt);
		if (!Number.isFinite(start)) return [];
		const end = run.completedAt ? Date.parse(run.completedAt) : assembledMs;
		return [
			{ start, end: Number.isFinite(end) ? Math.max(start, end) : start },
		];
	});
	if (spans.length === 0) return null;
	// Include writes just before creation or just after completion/clock skew.
	const marginMs = 60_000;
	return {
		from: new Date(Math.min(...spans.map((span) => span.start)) - marginMs),
		to: new Date(Math.max(...spans.map((span) => span.end)) + marginMs),
	};
}

export function elapsedMs(
	start: string | null,
	end: string | null,
): number | null {
	if (!start || !end) return null;
	const startMs = Date.parse(start);
	const endMs = Date.parse(end);
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
		return null;
	}
	return Math.round(endMs - startMs);
}

export function homeRunTraceLatency(input: {
	createdAt: string;
	completedAt: string | null;
	wakeReceipts: Array<{ queuedAt: string; ackedAt: string | null }>;
	synthesis: Array<{ createdAt: string }>;
}): HomeRunTrace["latency"] {
	const wakeQueueSamples = input.wakeReceipts.flatMap((wake) => {
		const value = elapsedMs(wake.queuedAt, wake.ackedAt);
		return value === null ? [] : [value];
	});
	const finalWakeQueuedAt = input.wakeReceipts
		.map((wake) => wake.queuedAt)
		.filter((value) => Number.isFinite(Date.parse(value)))
		.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
	const finalSynthesisAt = input.synthesis
		.map((item) => item.createdAt)
		.filter((value) => Number.isFinite(Date.parse(value)))
		.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
	return {
		parentElapsedMs: elapsedMs(input.createdAt, input.completedAt),
		maxWakeQueueMs:
			wakeQueueSamples.length > 0 ? Math.max(...wakeQueueSamples) : null,
		finalWakeToSynthesisMs: elapsedMs(
			finalWakeQueuedAt ?? null,
			finalSynthesisAt ?? null,
		),
	};
}
