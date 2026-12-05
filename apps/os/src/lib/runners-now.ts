import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import {
	groupRunnerProblems,
	isStaleRunnerReport,
	type RunnerProblemGroup,
	runnerStatus,
} from "./work-runners";

export type RunnersNowAction = { label: string; href: string };

/**
 * The one answer the runner pages open with: whether runners can pick up Work
 * right now, and the next thing a person has to do about it.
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
	/** When a reporting runner last picked up a task. */
	lastPickedUpAt: string | null;
	/** Set only when no runner is reporting: when the newest report was made. */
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

/** A runner that reports as up can still fail every pickup on a shared fault. */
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
			return "Reconnect the affected runners in the Tedix app.";
		case "shared_server":
			return "Check admission for the server problem affecting runners.";
		case "runner_down":
			return "Check runner setup on the affected computers and restart any runners that should be active.";
		case "waiting_on_person":
			return "Answer the open questions so those tasks can continue.";
		case "approval_required":
			return "Review the approvals needed to start Work.";
		case "coordinator_hold":
			return "Review the held tasks to see what they need to continue.";
		case "quota_limit":
			return "Check which runners are near their usage limit and whether a budget needs to change.";
		case "parked_failures":
			return "Review the tasks paused after repeated failures.";
		case "access_unverified":
			return "Check the connections needed by the affected tasks.";
		default:
			return "Review the runner check in admission.";
	}
}

export function summarizeRunnersNow(
	reports: readonly DispatcherHealthReport[],
	now: number,
): RunnersNow {
	const runners = reports.filter((report) => !isScheduledCheck(report));
	if (runners.length === 0) {
		return {
			state: "none",
			variant: "default",
			title: "No runners are set up",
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
	const problems = groupRunnerProblems(reports, now);
	if (fresh.length === 0) {
		return {
			state: "unknown",
			variant: "alert",
			title: "Runners have stopped reporting",
			description:
				"No runner has reported recently, so new Work is probably not being picked up. Check that the Tedix app is running on a runner computer.",
			action: { label: "Check runner setup", href: "/install" },
			leadProblemId: "stale_runners",
			otherProblems: problems.filter(
				(problem) => problem.id !== "stale_runners",
			),
			counts: [`${plural(runners.length, "runner")} last seen`],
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
		const up = status.kind === "busy" || status.kind === "idle";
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
		`${plural(fresh.length, "runner")} on ${plural(computers, "computer")}`,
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
			title: "Runners are not taking Work",
			description: lead
				? nextStep(lead)
				: "Check the Tedix app on a runner computer to see when it can start picking up Work.",
			action: lead
				? { label: lead.actionLabel, href: lead.actionHref }
				: { label: "Check runner setup", href: "/install" },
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
		variant: lead && lead.variant !== "secondary" ? "alert" : "default",
		title: "Runners are taking Work",
		description: lead
			? nextStep(lead)
			: "Nothing needs you right now. Runners pick up accepted Work on their own.",
		action: lead ? { label: lead.actionLabel, href: lead.actionHref } : null,
		leadProblemId: lead?.id ?? null,
		otherProblems: problems.slice(1),
		counts,
		lastPickedUpAt,
		lastReportedAt: null,
	};
}
