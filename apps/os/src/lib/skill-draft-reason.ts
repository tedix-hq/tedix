import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type {
	SkillRunSummary,
	SkillSchedule,
} from "@tedix/api-contract/schemas/skill-run-schemas";
import { plainRunErrorReason } from "@tedix/api-contract/utils/run-error";
import { splitChangeNotes } from "@/lib/skill-versions";
import { WORKFLOW_SOURCE_PATH } from "@/lib/skill-workflow-source";
import { normalizeD1Timestamp, shortDeadline } from "@/lib/time";

/*
 * Why a skill is a draft, read from what the skill page already loads: the
 * skill itself, its newest runs and its schedule. Nothing records "who turned
 * this off", so each reason states only what those records show. A failure
 * streak is the one automatic cause: a skill that is on is turned off after
 * this many failed runs in a row (SKILL_DEMOTION_CONSECUTIVE_FAILURES in
 * @tedix/db/queries/skill-lifecycle).
 */
export const FAILED_RUNS_BEFORE_TURN_OFF = 3;

/** Improvement proposals are working copies of another skill. */
const PROPOSAL_TAG = "workflow-improvement";

export type SkillDraftReasonKind =
	/** A proposed change to another skill. */
	| "proposal"
	/** The newest runs failed in a row, enough to turn a skill off. */
	| "failed_runs"
	/** It has never run. */
	| "never_run"
	/** This revision was saved after the latest run. */
	| "changed"
	/** Its newest test finished without reporting a pass, so it cannot turn on. */
	| "test_unreported"
	/** This revision has run, without a failure streak, and is not on. */
	| "not_turned_on"
	/** The runs are not loaded, so no cause is claimed. */
	| "unknown";

type SkillDraftRun = Pick<
	SkillRunSummary,
	| "id"
	| "status"
	| "skillRevision"
	| "startedAt"
	| "completedAt"
	| "trigger"
	| "testPassed"
>;

export type SkillDraftReason = {
	kind: SkillDraftReasonKind;
	title: string;
	/** What the records show, one plain sentence each. */
	why: string[];
	/** The newest failed run, when the newest finished run failed. */
	lastFailedRunId: string | null;
	/** Failed runs in a row at the top of the run history. */
	failedInARow: number;
	/** The newest run of this revision did not complete, so a test comes first. */
	testFirst: boolean;
	schedulePaused: boolean;
	next: string[];
};

function runTime(run: SkillDraftRun): string | null {
	const at = run.completedAt ?? run.startedAt;
	return at ? shortDeadline(normalizeD1Timestamp(at)) : null;
}

const on = (time: string | null) => (time ? ` on ${time}` : "");

/** One readable line from a run error: no stack, no line breaks. */
function plainRunError(error: string | null | undefined): string | null {
	const line = (error ?? "")
		.split("\n")
		.map((part) => part.trim())
		.find((part) => part.length > 0);
	const plain = (line ?? "")
		.replace(/^(?:Uncaught\s+)?(?:[A-Za-z]*Error):\s*/, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!plain) return null;
	return plain.length > 300 ? `${plain.slice(0, 299)}…` : plain;
}

export function skillDraftReason(input: {
	skill: Pick<
		SkillEntry,
		"lifecycleState" | "revision" | "revisionReasoning" | "tags" | "files"
	>;
	/** Newest first; undefined while the run history is not loaded. */
	runs: SkillDraftRun[] | undefined;
	schedules?: Array<Pick<SkillSchedule, "enabled">>;
	/** The error text of `lastFailedRunId`, once it is loaded. */
	lastError?: string | null;
	/** Owners and admins turn a skill on. */
	canTurnOn: boolean;
}): SkillDraftReason | null {
	const { skill, runs } = input;
	if (skill.lifecycleState !== "draft") return null;
	const executable = Boolean(skill.files?.[WORKFLOW_SOURCE_PATH]);
	const schedulePaused = (input.schedules ?? []).some(
		(schedule) => !schedule.enabled,
	);
	// Runs still going say nothing yet; canceled runs were stopped by someone.
	const settled = (runs ?? []).filter(
		(run) => run.status === "completed" || run.status === "failed",
	);
	let failedInARow = 0;
	for (const run of settled) {
		if (run.status !== "failed") break;
		failedInARow += 1;
	}
	const latest = settled[0];
	const latestAt = latest ? runTime(latest) : null;
	const lastFailedRunId = failedInARow > 0 ? (latest?.id ?? null) : null;
	const onThisRevision = settled.filter(
		(run) => run.skillRevision == null || run.skillRevision === skill.revision,
	);
	const latestTest = onThisRevision.find((run) => run.trigger === "test");
	const testUnreported =
		executable &&
		latestTest?.status === "completed" &&
		latestTest.testPassed === false;
	const testFirst =
		executable &&
		runs !== undefined &&
		(onThisRevision[0]?.status !== "completed" || testUnreported);
	const error = plainRunErrorReason(input.lastError);
	const errorLine = error ? [`Last error: ${error}`] : [];
	const note = plainRunError(
		splitChangeNotes(skill.revisionReasoning).messages[0],
	);
	const noteLine = note
		? [`Note saved with version ${skill.revision}: ${note}`]
		: [];
	const changedSinceRuns =
		settled.length > 0 && onThisRevision.length === 0
			? [
					`Version ${skill.revision} was saved after those runs and has not run yet.`,
				]
			: [];

	let kind: SkillDraftReasonKind;
	let title: string;
	let why: string[];
	if (skill.tags?.includes(PROPOSAL_TAG)) {
		kind = "proposal";
		title = "Draft: a proposed change to another skill";
		why = [
			"This is a working copy with a suggested improvement. It stays a draft and never runs on a schedule.",
			...noteLine,
		];
	} else if (runs === undefined) {
		kind = "unknown";
		title = "This skill is a draft";
		why = ["A draft does not run on a schedule."];
	} else if (failedInARow >= FAILED_RUNS_BEFORE_TURN_OFF) {
		kind = "failed_runs";
		title = `Draft after ${failedInARow} failed runs in a row`;
		why = [
			`Its last ${failedInARow} runs failed${latestAt ? `, most recently on ${latestAt}` : ""}. Tedix turns a skill off after ${FAILED_RUNS_BEFORE_TURN_OFF} failed runs in a row and keeps it off until someone turns it on.`,
			...errorLine,
			...changedSinceRuns,
		];
	} else if (settled.length === 0) {
		kind = "never_run";
		title = "Draft: not turned on yet";
		why = [
			runs.length > 0
				? "A new skill starts as a draft. No run of it has finished yet."
				: "A new skill starts as a draft. It has not run yet.",
			...noteLine,
		];
	} else if (onThisRevision.length === 0) {
		kind = "changed";
		title = `Draft since version ${skill.revision} was saved`;
		why = [
			`Someone changed this skill or turned it off after its latest run${on(latestAt)}. A changed skill stays a draft until it is turned on again, and version ${skill.revision} has not run yet.`,
			...noteLine,
		];
	} else if (testUnreported && latest?.status === "completed") {
		kind = "test_unreported";
		title = "Draft: its test did not say it passed";
		why = [
			"The test ran to the end, but the skill never reported that the result was right. Tedix turns a skill on only after a test that does.",
			...noteLine,
		];
	} else {
		kind = "not_turned_on";
		title = "Draft: this version is not turned on";
		why = [
			latest?.status === "failed"
				? `Its latest run failed${on(latestAt)}. Tedix did not turn it off: that takes ${FAILED_RUNS_BEFORE_TURN_OFF} failed runs in a row.`
				: `Its latest run completed${on(latestAt)}, so failed runs are not the reason. It is new, or someone turned it off.`,
			...(latest?.status === "failed" ? errorLine : []),
			...noteLine,
		];
	}
	if (schedulePaused && kind !== "proposal")
		why.push("Its schedule is paused, so no scheduled runs start.");

	const next: string[] = [];
	if (kind === "proposal") {
		next.push(
			"Review it on the Versions tab of the skill it would change, and adopt it there if it is better.",
		);
	} else {
		if (lastFailedRunId)
			next.push("Open the failed run, see what went wrong and fix it.");
		if (!input.canTurnOn) {
			next.push("Ask an owner or admin to turn this skill on.");
		} else if (kind === "test_unreported") {
			next.push(
				"Ask an agent in chat to make this skill check its own result during a test and report that it passed.",
				"Run the test again. The skill turns on once it passes.",
			);
		} else if (executable) {
			next.push(
				...(testFirst
					? ["Run a test. The skill turns on once the test passes."]
					: [
							"Run a test if this version has not passed one yet.",
							"Turn it on.",
						]),
			);
		} else {
			next.push("Turn it on when its instructions are ready.");
		}
		if (schedulePaused)
			next.push(
				"Open the Settings tab and turn the schedule back on if it is still paused.",
			);
	}
	return {
		kind,
		title,
		why,
		lastFailedRunId,
		failedInARow,
		testFirst,
		schedulePaused,
		next,
	};
}
