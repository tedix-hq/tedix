import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import {
	type RunnerProblemGroup,
	groupRunnerProblems,
} from "./runner-skip-reasons";
import { isAgentLane } from "./computer-agent-rows";
import { isStaleRunnerReport, runnerStatus } from "./work-runners";

export type RunnersNowAction = { label: string; href: string };

/**
 * The one answer agent status opens with: whether agents on your computers
 * can pick up Work right now, and the next thing a person has to do about it.
 */
export type RunnersNow = {
	state: "taking" | "not_taking" | "unknown" | "none";
	variant: "default" | "alert" | "error";
	title: string;
	description: string;
	/** Absent when nothing needs a person; the page supplies its own next step. */
	action: RunnersNowAction | null;
	/** The problem this summary already states, so a page lists only the others. */
	leadProblemId: string | null;
	/** Every other open problem, in the order the page should list them. */
	otherProblems: RunnerProblemGroup[];
	counts: string[];
	/** When a reporting agent last picked up a task. */
	lastPickedUpAt: string | null;
	/** Set only when no agent is reporting: when the newest report was made. */
	lastReportedAt: string | null;
};

const SET_UP: RunnersNowAction = {
	label: "Set up this computer",
	href: "/install",
};

function plural(count: number, singular: string, pluralForm = `${singular}s`) {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

function isScheduledCheck(report: DispatcherHealthReport): boolean {
	return (
		report.duty?.kind === "task" ||
		(!report.duty && report.lane === "supervisor-lead")
	);
}

/** An agent that reports as up can still fail every pickup on a shared fault. */
function hasSharedFault(report: DispatcherHealthReport): boolean {
	return Boolean(
		sharedRunnerProblem(report.duty?.lastProblem ?? "") ??
		sharedRunnerProblem(report.topReason?.reason ?? ""),
	);
}

function newest(values: Iterable<string | null | undefined>): string | null {
	let latest: string | null = null;
	for (const value of values) {
		if (!value || !Number.isFinite(Date.parse(value))) continue;
		if (!latest || Date.parse(value) > Date.parse(latest)) latest = value;
	}
	return latest;
}

function nextStep(problem: RunnerProblemGroup): string {
	switch (problem.id) {
		case "shared_sign_in":
			return "Sign the affected agents in again in the Tedix app.";
		case "shared_server":
			return "See what the Tedix server problem is and when it started.";
		case "runner_down":
			return "Check setup on the affected computers and restart any agents that should be running.";
		case "waiting_on_person":
			return "Answer the open questions so those tasks can continue.";
		case "approval_required":
			return "Review the approvals needed to start Work.";
		case "coordinator_hold":
			return "Review the paused tasks to see what they need to continue.";
		case "quota_limit":
			return "Check which agents are near their plan limit and whether a spending limit needs to change.";
		case "parked_failures":
			return "Review the tasks paused after repeated failures.";
		case "access_unverified":
			return "Check the connections needed by the affected tasks.";
		default:
			return "See what the scheduled check found.";
	}
}

export function summarizeRunnersNow(
	reports: readonly DispatcherHealthReport[],
	now: number,
	problems = groupRunnerProblems(reports, now),
): RunnersNow {
	const runners = reports.filter(
		(report) => isAgentLane(report) && !isScheduledCheck(report),
	);
	if (runners.length === 0) {
		return {
			state: "none",
			variant: "default",
			title: "No computers are set up",
			description:
				"Nothing picks up Work until a computer is set up to run tasks for this organization.",
			action: SET_UP,
			leadProblemId: null,
			otherProblems: [],
			counts: [],
			lastPickedUpAt: null,
			lastReportedAt: null,
		};
	}

	const fresh = runners.filter((report) => !isStaleRunnerReport(report, now));
	if (fresh.length === 0) {
		return {
			state: "unknown",
			variant: "alert",
			title: "Computers have stopped reporting",
			description:
				"No computer has reported recently, so new Work is probably not being picked up. Check that the Tedix app is running.",
			action: { label: "Check setup", href: "/install" },
			leadProblemId: "stale_runners",
			otherProblems: problems.filter(
				(problem) => problem.id !== "stale_runners",
			),
			counts: [`${plural(runners.length, "agent")} last seen`],
			lastPickedUpAt: null,
			lastReportedAt: newest(
				runners.map((report) => report.duty?.observedAt ?? report.observedAt),
			),
		};
	}

	let working = 0;
	let tasks = 0;
	let ready = 0;
	let down = 0;
	for (const report of fresh) {
		const status = runnerStatus(report, now);
		const up =
			status.kind === "busy" ||
			status.kind === "idle" ||
			status.kind === "needs_you";
		if (!up || hasSharedFault(report)) {
			down++;
		} else if (status.kind === "busy") {
			working++;
			const activity = report.duty?.activity;
			tasks += Math.max(
				activity?.currentCount ?? 0,
				activity?.current.length ?? 0,
			);
		} else {
			ready++;
		}
	}
	const computers = new Set(fresh.map((report) => report.reporterId)).size;
	const counts = [
		`${plural(fresh.length, "agent")} on ${plural(computers, "computer")}`,
		working > 0
			? `${working} working on ${plural(tasks, "task")}`
			: "none working",
		`${ready} ready`,
		...(down > 0 ? [`${down} not taking Work`] : []),
	];
	const lastPickedUpAt = newest(fresh.map((report) => report.lastAdmissionAt));

	if (working + ready === 0) {
		const lead =
			problems.find((problem) => problem.variant === "error") ?? problems[0];
		return {
			state: "not_taking",
			variant: "error",
			title: "Agents are not taking Work",
			description: lead
				? nextStep(lead)
				: "Check the Tedix app on your computers to see when agents can start picking up Work.",
			action: lead
				? { label: lead.actionLabel, href: lead.actionHref }
				: { label: "Check setup", href: "/install" },
			leadProblemId: lead?.id ?? null,
			otherProblems: problems.filter((problem) => problem !== lead),
			counts,
			lastPickedUpAt,
			lastReportedAt: null,
		};
	}

	const lead = problems[0];
	return {
		state: "taking",
		variant: "default",
		title: "Agents are taking Work",
		description: lead
			? nextStep(lead)
			: "Agents pick up accepted Work on their own.",
		action: lead ? { label: lead.actionLabel, href: lead.actionHref } : null,
		leadProblemId: lead?.id ?? null,
		otherProblems: problems.slice(1),
		counts,
		lastPickedUpAt,
		lastReportedAt: null,
	};
}
