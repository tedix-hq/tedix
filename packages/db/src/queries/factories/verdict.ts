import type { WorkspaceSkillRunsAt } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";

/** Silence limit when the schedule's cron cannot be read. */
const FACTORY_MAX_SILENCE_MS = 26 * 60 * 60 * 1000;
/** A schedule this far past its due time did not fire. */
const FACTORY_OVERDUE_GRACE_MS = 60 * 60 * 1000;

export type FactoryVerdict =
	| "healthy"
	| "idle"
	| "failing"
	| "not_firing"
	| "paused"
	| "pending";

/** Proof runs are manual runs; `lastProofRun` also identifies the latest proof. */
export type FactoryRunTrigger = "schedule" | "manual";

export interface FactoryRunOutputs {
	workItemsCreated: number;
	/** Comments outside the health item: discussion the run added to Work. */
	comments: number;
	/** Scorecard comments the run wrote on its own health item. */
	scorecards: number;
	outputRevisions: number;
	emailSends: number;
}

export interface FactoryHealthRun {
	runId: string;
	executionEpoch: number;
	status: string;
	trigger: FactoryRunTrigger;
	firedAt: string | null;
	finishedAt: string | null;
	error: string | null;
	outputs: FactoryRunOutputs;
	/** Work, comments, Output revisions and email sends; scorecards excluded. */
	delivered: number;
}

export interface FactoryHealthEntry {
	slug: string;
	name: string;
	skillId: string;
	lifecycleState: string | null;
	ownerTediId: string | null;
	ownerTediName: string | null;
	projectId: string | null;
	projectKey: string | null;
	objectiveId: string | null;
	healthWorkItemId: string | null;
	workspaceId: string | null;
	cron: string | null;
	scheduleEnabled: boolean;
	nextFireAt: string | null;
	lastFiredAt: string | null;
	scheduleError: string | null;
	ranToday: boolean;
	lastProofRun: {
		runId: string;
		status: string;
		firedAt: string | null;
		finishedAt: string | null;
	} | null;
	runs: FactoryHealthRun[];
	verdict: FactoryVerdict;
	reason: string;
}

/** SQLite `YYYY-MM-DD HH:MM:SS` is UTC; ISO strings parse as-is. */
export function factoryTimestampMs(value: string | null | undefined): number {
	if (!value) return Number.NaN;
	const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
		? `${value.replace(" ", "T")}Z`
		: value;
	return Date.parse(iso);
}

export const TERMINAL_RUN_STATUSES = new Set([
	"completed",
	"failed",
	"canceled",
	"skipped",
]);

export interface FactoryVerdictInput {
	now: Date;
	lifecycleState: string | null;
	schedule: {
		enabled: boolean;
		cron: string;
		/** Local slots the scheduler follows instead of the cron. */
		runsAt?: WorkspaceSkillRunsAt | null;
		nextFireAt: string;
		lastError: string | null;
	} | null;
	/** Non-probe runs, newest first. */
	runs: Array<
		Pick<
			FactoryHealthRun,
			"runId" | "status" | "firedAt" | "error" | "delivered"
		> & { resultSummary?: string | null }
	>;
}

/** The schedule's next fire after `afterMs`, or null when it is unreadable. */
function expectedFireAfter(
	schedule: NonNullable<FactoryVerdictInput["schedule"]>,
	afterMs: number,
): string | null {
	try {
		return nextSkillScheduleFireAt(schedule.cron, afterMs, schedule.runsAt);
	} catch {
		return null;
	}
}

/**
 * One verdict per factory. Order matters: a factory that is not firing is not
 * judged on a stale last run, and a failed last run outranks an earlier
 * success.
 */
export function factoryVerdict(input: FactoryVerdictInput): {
	verdict: FactoryVerdict;
	reason: string;
} {
	const now = input.now.getTime();
	const { schedule } = input;
	if (!schedule) {
		return {
			verdict: "not_firing",
			reason:
				input.lifecycleState === "draft"
					? "The lane skill is a draft, so it has no schedule. Run it once with {probe:true}, then activate it."
					: "The lane skill has no schedule.",
		};
	}
	if (!schedule.enabled) {
		return { verdict: "paused", reason: "The schedule is turned off." };
	}
	const due = factoryTimestampMs(schedule.nextFireAt);
	if (Number.isFinite(due) && due < now - FACTORY_OVERDUE_GRACE_MS) {
		return {
			verdict: "not_firing",
			reason: `The schedule was due at ${schedule.nextFireAt} and did not fire${schedule.lastError ? `: ${schedule.lastError}` : "."}`,
		};
	}
	const latest = input.runs[0];
	if (!latest) {
		return Number.isFinite(due)
			? {
					verdict: "pending",
					reason: `No run yet; the first is due at ${schedule.nextFireAt}.`,
				}
			: {
					verdict: "not_firing",
					reason:
						"No recent runs, and the next scheduled time could not be read.",
				};
	}
	const lastFired = factoryTimestampMs(latest.firedAt);
	const expected = Number.isFinite(lastFired)
		? expectedFireAfter(schedule, lastFired)
		: null;
	if (expected && Date.parse(expected) < now - FACTORY_OVERDUE_GRACE_MS) {
		return {
			verdict: "not_firing",
			reason: `The last run fired at ${latest.firedAt}; the next was due at ${expected} and did not fire.`,
		};
	}
	if (!expected && now - lastFired > FACTORY_MAX_SILENCE_MS) {
		return {
			verdict: "not_firing",
			reason: `The last run fired at ${latest.firedAt}, more than a day ago.`,
		};
	}
	const terminal = input.runs.find((run) =>
		TERMINAL_RUN_STATUSES.has(run.status),
	);
	if (!terminal) {
		return {
			verdict: "pending",
			reason: `Run ${latest.runId} is ${latest.status}; no run has finished yet.`,
		};
	}
	if (terminal.status === "skipped") {
		return {
			verdict: "idle",
			reason: `Run ${terminal.runId} skipped: ${terminal.resultSummary ?? "outside its local slot."}`,
		};
	}
	if (terminal.status !== "completed") {
		return {
			verdict: "failing",
			reason: `Run ${terminal.runId} ${terminal.status}${terminal.error ? `: ${terminal.error}` : "."}`,
		};
	}
	if (terminal.delivered === 0) {
		return {
			verdict: "idle",
			reason: terminal.resultSummary
				? `Run ${terminal.runId} completed with no attributed delivery: ${terminal.resultSummary}`
				: `Run ${terminal.runId} completed with no attributed Work, comments, Output revisions or email sends.`,
		};
	}
	return {
		verdict: "healthy",
		reason: `Run ${terminal.runId} succeeded and delivered ${terminal.delivered} result${terminal.delivered === 1 ? "" : "s"}.`,
	};
}
