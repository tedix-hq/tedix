import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { describeTool, plainRuntimeLabel } from "./delegation-activity-labels";
import { delegationSteps } from "./delegation-activity-steps";
import type {
	DelegationEvent,
	DelegationLiveState,
	DelegationPhase,
} from "./delegation-activity-types";

/** No recorded activity for this long reads as "may be stuck". */
const DELEGATION_STALL_AFTER_MS = 3 * 60_000;

/** "last activity" is noise until the run has been quiet for this long. */
export const DELEGATION_IDLE_NOTICE_AFTER_MS = 30_000;

function parse(iso: string | null | undefined): number | null {
	if (!iso) return null;
	const at = Date.parse(iso);
	return Number.isNaN(at) ? null : at;
}

function latest(...values: (string | null | undefined)[]): string | null {
	let best: string | null = null;
	let bestAt = -Infinity;
	for (const value of values) {
		const at = parse(value);
		if (at != null && at > bestAt) {
			best = value!;
			bestAt = at;
		}
	}
	return best;
}

/**
 * Live state of one delegated run, derived from the parent run row (status,
 * progress, timing) and, when loaded, the delegated tedi's own event stream.
 * Pure, so the card, the details drawer and tests read the same answer to
 * "is it still working, and what is it doing?".
 */
export function delegationLiveState(input: {
	run: Pick<
		HomeRun,
		| "status"
		| "progress"
		| "createdAt"
		| "startedAt"
		| "completedAt"
		| "updatedAt"
		| "usage"
	>;
	events?: readonly DelegationEvent[];
	/** Latest child event time the server summarised, if known. */
	latestEventAt?: string | null;
	now: number;
	stallAfterMs?: number;
}): DelegationLiveState {
	const { run, now } = input;
	const steps = delegationSteps(input.events ?? []);
	const startedAt = run.startedAt ?? run.createdAt;
	const lastActivityAt = latest(
		startedAt,
		run.updatedAt,
		input.latestEventAt,
		...(input.events ?? []).map((event) => event.createdAt),
	);
	const terminal =
		run.status === "completed" ||
		run.status === "failed" ||
		run.status === "canceled";
	const start = parse(startedAt);
	const end = terminal ? parse(run.completedAt ?? run.updatedAt) : now;
	const elapsedMs =
		start != null && end != null && end >= start ? end - start : null;
	const last = parse(lastActivityAt);
	const idleMs = !terminal && last != null ? Math.max(0, now - last) : null;
	const stalled =
		(run.status === "running" || run.status === "queued") &&
		idleMs != null &&
		idleMs >= (input.stallAfterMs ?? DELEGATION_STALL_AFTER_MS);
	const phase: DelegationPhase = terminal
		? (run.status as "completed" | "failed" | "canceled")
		: run.status === "requires_approval"
			? "waiting"
			: stalled
				? "stalled"
				: run.status === "queued"
					? "queued"
					: "working";

	const progress = run.progress;
	const runningTool = [...steps]
		.reverse()
		.find((step) => step.status === "running");
	const currentStep = terminal
		? null
		: (plainRuntimeLabel(progress?.detail) ??
			(runningTool?.detail ? describeTool(runningTool.detail).now : null) ??
			(runningTool ? runningTool.label : null) ??
			plainRuntimeLabel(progress?.label) ??
			(steps.length ? `Last step: ${steps[steps.length - 1]!.label}` : null));

	return {
		phase,
		currentStep,
		elapsedMs,
		lastActivityAt,
		idleMs,
		steps,
		costUsd: run.usage?.costUsd ?? null,
	};
}

/** "12s", "4 min", "2 h" — compact age for "last activity" copy. */
export function shortAge(ms: number): string {
	if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1_000))}s`;
	if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`;
	return `${Math.floor(ms / 3_600_000)} h`;
}
