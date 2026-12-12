import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import { runnerDisplayName } from "./runner-names";
import { isStaleRunnerReport, runnerStatus } from "./work-runners";

export type SkipCategory =
	| "coordinator_hold"
	| "held"
	| "waiting_on_person"
	| "approval"
	| "quota"
	| "parked"
	| "access"
	| "no_coordinator"
	| "other";

export type ParsedSkipReason = {
	category: SkipCategory;
	badgeLabel: string;
	detail: string;
	explicitHoldReason?: string;
};

export type RunnerSkipSummary = {
	sampleCount: number;
	totalCount: number;
	incomplete: boolean;
	isSampled: boolean;
	idleTotal: number;
	idleBreakdown: string[];
	sampleLabel: string | null;
	rowBadgeLabel: string | null;
};

export type RunnerProblemGroup = {
	id: string;
	variant: "error" | "alert" | "secondary";
	title: string;
	description?: string;
	actionLabel: string;
	actionHref: string;
	count: number;
};

/**
 * Extracts human-readable text from Admission-not-ready JSON payloads if present.
 */
function extractAdmissionDetail(reason: string): string {
	const jsonStart = reason.indexOf("[{");
	if (jsonStart === -1) return reason;
	try {
		const parsed = JSON.parse(reason.slice(jsonStart)) as Array<{
			code?: string;
			detail?: string;
		}>;
		const details = parsed
			.map((entry) => entry.detail?.trim())
			.filter((detail): detail is string => Boolean(detail));
		if (details.length > 0) return details.join(" · ");
	} catch {
		// Truncated JSON from a 500-char cap: pull out the detail field if visible.
		const detailMatch = /"detail"\s*:\s*"([^"]+)/.exec(reason);
		if (detailMatch?.[1]) return detailMatch[1];
	}
	return reason;
}

export function parseSkipReason(reason: string): ParsedSkipReason {
	const trimmed = reason.trim();
	if (/not_before/i.test(trimmed)) {
		return {
			category: "parked",
			badgeLabel: "Parked",
			detail: extractAdmissionDetail(trimmed),
		};
	}

	// Explicit coordinator hold (added in commit 6871ce4f8c)
	if (/^Coordinator hold\b/i.test(trimmed)) {
		const explicit = trimmed.replace(/^Coordinator hold\s*:?\s*/i, "").trim();
		return {
			category: "coordinator_hold",
			badgeLabel: "Paused",
			detail: explicit || "Paused until Tedix assigns it",
			explicitHoldReason: explicit || undefined,
		};
	}

	if (/held after|execution\.held|retained receipt.*held/i.test(trimmed)) {
		return {
			category: "held",
			badgeLabel: "Paused",
			detail: extractAdmissionDetail(trimmed),
		};
	}

	if (
		/Existing Interaction|Needs the owner|waiting on a person|human|person|Interaction|delegation|consent|MFA/i.test(
			trimmed,
		)
	) {
		return {
			category: "waiting_on_person",
			badgeLabel: "Waiting for you",
			detail: extractAdmissionDetail(trimmed),
		};
	}

	if (
		/approval_blocked|waiting for (?:owner )?approval|Missing approval risk|Approval risk:/i.test(
			trimmed,
		)
	) {
		return {
			category: "approval",
			badgeLabel: "Approval required",
			detail: extractAdmissionDetail(trimmed),
		};
	}

	if (
		/near-limit|out of credits|at its limit|rate limit|quota/i.test(trimmed)
	) {
		return {
			category: "quota",
			badgeLabel: "Usage limit",
			detail: extractAdmissionDetail(trimmed),
		};
	}

	if (/Failed \d+ times|Deferred \d+ times|not_before/i.test(trimmed)) {
		return {
			category: "parked",
			badgeLabel: "Parked",
			detail: extractAdmissionDetail(trimmed),
		};
	}

	if (
		/tool policy could not be verified|access could not be verified|mcp_access_revalidation_required|requires (?:its owner or steward|a current active organization owner)/i.test(
			trimmed,
		)
	) {
		return {
			category: "access",
			badgeLabel: "Access check",
			detail: extractAdmissionDetail(trimmed),
		};
	}

	if (/no ready coordinator/i.test(trimmed)) {
		return {
			category: "no_coordinator",
			badgeLabel: "Not assigned yet",
			detail: "Waiting for Tedix to choose who takes it",
		};
	}

	return {
		category: "other",
		badgeLabel: "Passed on",
		detail: extractAdmissionDetail(trimmed),
	};
}

/**
 * Formats a masked skip reason detail for display.
 * Keeps reason grouping masked in the payload while preventing literal `<time>`
 * placeholders from appearing in the UI for both current (typed `retryAt`) and
 * older runner reports (no `retryAt`).
 */
export function formatSkipDetail(
	detail: string,
	retryAt?: string | null,
): string {
	if (!detail.includes("<time>")) return detail;
	if (retryAt) {
		return detail
			.replace(/Recheck at <time>;\s*/gi, "")
			.replace(/Recheck at <time>\.?\s*/gi, "")
			.replace(
				/Waits for its start date,\s*<time>\.?/gi,
				"Waits for its start date.",
			)
			.replace(/\s+until\s+<time>/gi, "")
			.replace(/<time>/g, "scheduled time")
			.replace(/\s{2,}/g, " ")
			.replace(/\.\s+([a-z])/g, (_, ch: string) => `. ${ch.toUpperCase()}`)
			.trim();
	}
	return detail
		.replace(/Recheck at <time>/gi, "Recheck time not reported by runner")
		.replace(
			/Waits for its start date,\s*<time>/gi,
			"Waits for its start date (time not reported by runner)",
		)
		.replace(/\buntil\s+<time>/gi, "until reset (time not reported by runner)")
		.replace(/<time>/g, "time not reported by runner")
		.replace(/\s{2,}/g, " ")
		.trim();
}

const SKIP_SAMPLE_CAP = 20;

export function summarizeRunnerSkips(
	lane: DispatcherHealthReport,
): RunnerSkipSummary {
	const sampleCount = lane.duty?.skips?.entries.length ?? 0;
	const reportedTotal = lane.duty?.skips?.total;
	const idle = lane.duty?.idle;
	const idleBreakdown = idle
		? ([
				idle.held > 0 ? `${idle.held} paused` : null,
				idle.waitingOnPerson > 0
					? `${idle.waitingOnPerson} waiting for you`
					: null,
				idle.noCoordinator > 0
					? `${idle.noCoordinator} not assigned yet`
					: null,
				idle.other > 0 ? `${idle.other} other` : null,
			].filter(Boolean) as string[])
		: [];
	const idleTotal = idle
		? idle.held + idle.waitingOnPerson + idle.noCoordinator + idle.other
		: 0;
	const totalCount = Math.max(sampleCount, reportedTotal ?? 0, idleTotal);
	const incomplete = idle?.complete === false;
	const atSampleCap =
		sampleCount >= SKIP_SAMPLE_CAP &&
		reportedTotal === undefined &&
		idleTotal <= sampleCount;
	const isSampled = totalCount > sampleCount || incomplete || atSampleCap;
	const totalDisplay = `${totalCount}${incomplete || atSampleCap ? "+" : ""}`;

	const sampleLabel =
		sampleCount > 0
			? isSampled
				? `Showing ${sampleCount} of ${totalDisplay} skipped tasks`
				: `Showing ${sampleCount} skipped ${sampleCount === 1 ? "task" : "tasks"}`
			: null;

	const rowBadgeLabel =
		totalCount > 0
			? `Skipped ${totalDisplay} ${totalDisplay === "1" ? "task" : "tasks"}`
			: null;

	return {
		sampleCount,
		totalCount,
		incomplete,
		isSampled,
		idleTotal,
		idleBreakdown,
		sampleLabel,
		rowBadgeLabel,
	};
}

function plural(count: number, singular: string, pluralForm = `${singular}s`) {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

function listNames(names: Iterable<string>): string {
	const unique = [...new Set(names)].sort();
	if (unique.length <= 3) return unique.join(", ");
	return `${unique.slice(0, 3).join(", ")} +${unique.length - 3} more`;
}

export function groupRunnerProblems(
	reports: readonly DispatcherHealthReport[],
	now: number,
): RunnerProblemGroup[] {
	if (reports.length === 0) return [];
	const fresh = reports.filter((report) => !isStaleRunnerReport(report, now));
	if (fresh.length === 0) {
		return [
			{
				id: "stale_runners",
				variant: "alert",
				title: "No computers have reported recently",
				description:
					"What your agents are doing is unknown until a computer reports back.",
				actionLabel: "Check setup",
				actionHref: "/install",
				count: reports.length,
			},
		];
	}

	const groups: RunnerProblemGroup[] = [];
	const shared = new Map<string, { runners: string[]; since: string | null }>();
	for (const report of fresh) {
		if (report.duty?.kind === "task" || report.lane === "supervisor-lead")
			continue;
		const cause =
			sharedRunnerProblem(report.duty?.lastProblem ?? "") ??
			sharedRunnerProblem(report.topReason?.reason ?? "");
		if (!cause) continue;
		const group = shared.get(cause) ?? { runners: [], since: null };
		group.runners.push(
			`${runnerDisplayName(report)} (${report.machineName || "Unknown machine"})`,
		);
		const since = report.duty?.problemSince;
		if (since && (!group.since || Date.parse(since) < Date.parse(group.since)))
			group.since = since;
		shared.set(cause, group);
	}
	for (const [cause, group] of shared) {
		groups.push({
			id: `shared_${cause}`,
			variant: "error",
			title:
				cause === "server"
					? "A Tedix server problem is stopping agents"
					: "Agents need to sign in again",
			description: `${group.runners.join(", ")}. ${group.since ? `Started ${group.since}.` : "Start time unknown."}`,
			actionLabel: cause === "server" ? "See details" : "Check sign-in",
			actionHref: cause === "server" ? "/work?tab=in-progress" : "/install",
			count: group.runners.length,
		});
	}

	// 1. Stopped or failed service runners
	const downRunners: string[] = [];
	const downDetails = new Set<string>();
	const scheduledProblems = new Set<string>();
	for (const report of fresh) {
		const status = runnerStatus(report, now);
		const isTask =
			report.duty?.kind === "task" ||
			(!report.duty && report.lane === "supervisor-lead");
		if (isTask) {
			if (report.duty?.lastProblem) {
				scheduledProblems.add(report.duty.lastProblem);
			}
			continue;
		}
		if (
			(status.kind === "stopped" || status.kind === "failed") &&
			!sharedRunnerProblem(report.duty?.lastProblem ?? "") &&
			!sharedRunnerProblem(report.topReason?.reason ?? "")
		) {
			downRunners.push(runnerDisplayName(report));
			if (report.duty?.lastProblem) {
				downDetails.add(extractAdmissionDetail(report.duty.lastProblem));
			}
		}
	}
	if (downRunners.length > 0) {
		groups.push({
			id: "runner_down",
			variant: "error",
			title: `${plural(downRunners.length, "agent")} stopped`,
			description: downDetails.size
				? `${listNames(downRunners)}: ${[...downDetails][0]}`
				: `${listNames(downRunners)} stopped running.`,
			actionLabel: "Check setup",
			actionHref: "/install",
			count: downRunners.length,
		});
	}

	// Collect deduplicated skip/wait/problem signals across fresh service runners
	const waitingItems = new Set<string>();
	const waitingRunners = new Set<string>();
	let idleWaitingFloor = 0;

	const approvalItems = new Set<string>();
	const approvalRunners = new Set<string>();

	const holdItems = new Set<string>();
	const holdRunners = new Set<string>();
	const explicitHoldReasons = new Set<string>();
	let idleHeldFloor = 0;

	const quotaRunners = new Set<string>();
	const quotaDetails = new Set<string>();

	const parkedItems = new Set<string>();
	const parkedRunners = new Set<string>();

	const accessItems = new Set<string>();
	const accessRunners = new Set<string>();

	for (const report of fresh) {
		const isTask =
			report.duty?.kind === "task" ||
			(!report.duty && report.lane === "supervisor-lead");
		if (isTask) continue;
		const name = runnerDisplayName(report);
		const idle = report.duty?.idle;
		if (idle) {
			idleWaitingFloor = Math.max(idleWaitingFloor, idle.waitingOnPerson);
			idleHeldFloor = Math.max(idleHeldFloor, idle.held);
		}

		for (const wait of report.duty?.activity?.waiting ?? []) {
			if (wait.reason === "reply") {
				waitingItems.add(wait.id);
				waitingRunners.add(name);
			} else if (wait.reason === "held") {
				holdItems.add(wait.id);
				holdRunners.add(name);
			}
		}

		for (const skip of report.duty?.skips?.entries ?? []) {
			const parsed = parseSkipReason(skip.reason);
			switch (parsed.category) {
				case "coordinator_hold":
				case "held":
					holdItems.add(skip.workItemId);
					holdRunners.add(name);
					if (parsed.explicitHoldReason) {
						explicitHoldReasons.add(parsed.explicitHoldReason);
					}
					break;
				case "waiting_on_person":
					waitingItems.add(skip.workItemId);
					waitingRunners.add(name);
					break;
				case "approval":
					approvalItems.add(skip.workItemId);
					approvalRunners.add(name);
					break;
				case "quota":
					quotaRunners.add(name);
					quotaDetails.add(parsed.detail);
					break;
				case "parked":
					parkedItems.add(skip.workItemId);
					parkedRunners.add(name);
					break;
				case "access":
					accessItems.add(skip.workItemId);
					accessRunners.add(name);
					break;
				default:
					break;
			}
		}

		if (report.duty?.lastProblem) {
			const parsed = parseSkipReason(report.duty.lastProblem);
			if (parsed.category === "approval") {
				approvalRunners.add(name);
			} else if (parsed.category === "quota") {
				quotaRunners.add(name);
				quotaDetails.add(parsed.detail);
			} else if (parsed.category === "parked") {
				parkedRunners.add(name);
			} else if (parsed.category === "access") {
				accessRunners.add(name);
			} else if (
				parsed.category === "coordinator_hold" ||
				parsed.category === "held"
			) {
				holdRunners.add(name);
				if (parsed.explicitHoldReason) {
					explicitHoldReasons.add(parsed.explicitHoldReason);
				}
			}
		}
	}

	const waitingCount = Math.max(waitingItems.size, idleWaitingFloor);
	if (waitingCount > 0) {
		groups.push({
			id: "waiting_on_person",
			variant: "alert",
			title: `${plural(waitingCount, "task")} waiting for you`,
			description: waitingRunners.size
				? `Blocking ${listNames(waitingRunners)}.`
				: undefined,
			actionLabel: `Answer ${plural(waitingCount, "open question")}`,
			actionHref: "/work?tab=needs-you&type=questions",
			count: waitingCount,
		});
	}

	if (approvalItems.size > 0 || approvalRunners.size > 0) {
		const count = approvalItems.size || approvalRunners.size;
		groups.push({
			id: "approval_required",
			variant: "alert",
			title:
				approvalItems.size > 0
					? `${plural(approvalItems.size, "task")} waiting for approval`
					: "Approval required before work can start",
			description: approvalRunners.size
				? `Blocking ${listNames(approvalRunners)}.`
				: undefined,
			actionLabel: "Review approvals",
			actionHref: "/work?tab=needs-you&type=approvals",
			count,
		});
	}

	const holdCount = Math.max(holdItems.size, idleHeldFloor);
	if (holdCount > 0 || explicitHoldReasons.size > 0) {
		const count = Math.max(holdCount, explicitHoldReasons.size);
		const reasonsList = [...explicitHoldReasons].slice(0, 2).join(" · ");
		groups.push({
			id: "coordinator_hold",
			variant: "alert",
			title:
				explicitHoldReasons.size > 0
					? `${plural(count, "task")} paused by Tedix`
					: `${plural(count, "task")} paused`,
			description: reasonsList
				? `${reasonsList}${holdRunners.size ? ` (${listNames(holdRunners)})` : ""}`
				: holdRunners.size
					? `Paused on ${listNames(holdRunners)}.`
					: undefined,
			actionLabel: "Review paused work",
			actionHref: "/work?tab=in-progress",
			count,
		});
	}

	if (quotaRunners.size > 0) {
		groups.push({
			id: "quota_limit",
			variant: "alert",
			title: `${listNames(quotaRunners)} near usage limit`,
			description: [...quotaDetails][0],
			actionLabel: "Check spending limits",
			actionHref: "/usage",
			count: quotaRunners.size,
		});
	}

	if (parkedItems.size > 0 || parkedRunners.size > 0) {
		const count = parkedItems.size || parkedRunners.size;
		groups.push({
			id: "parked_failures",
			variant: "alert",
			title:
				parkedItems.size > 0
					? `${plural(parkedItems.size, "task")} parked after repeated failures`
					: "Tasks parked after repeated failures",
			description: parkedRunners.size
				? `Passed on by ${listNames(parkedRunners)}.`
				: undefined,
			actionLabel: "Inspect parked work",
			actionHref: "/work?tab=in-progress",
			count,
		});
	}

	if (accessItems.size > 0 || accessRunners.size > 0) {
		const count = accessItems.size || accessRunners.size;
		groups.push({
			id: "access_unverified",
			variant: "alert",
			title: "Access check blocking work",
			description: accessRunners.size
				? `Blocking ${listNames(accessRunners)}.`
				: undefined,
			actionLabel: "Check connections",
			actionHref: "/account/connections",
			count,
		});
	}

	if (scheduledProblems.size > 0) {
		groups.push({
			id: "scheduled_check_failed",
			variant: "secondary",
			title: "Scheduled check reported a problem",
			description: [...scheduledProblems][0],
			actionLabel: "See details",
			actionHref: "/work?tab=in-progress",
			count: scheduledProblems.size,
		});
	}

	return groups;
}
