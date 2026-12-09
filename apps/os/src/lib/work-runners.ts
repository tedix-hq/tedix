import type {
	DispatcherHealthReport,
	NativeProviderActivity,
} from "@tedix/api-contract/schemas/dispatcher-health";
import type { WorkAttemptProjectionSchema } from "@tedix/api-contract/schemas/work-items";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type * as z from "zod";
import { sentenceCase } from "@/lib/format";
import { workActorReference } from "@/lib/work-actor";
import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";

export type WorkAttemptProjection = z.infer<typeof WorkAttemptProjectionSchema>;

export type RunnerStatusKind =
	| "busy"
	| "idle"
	| "needs_you"
	| "waiting"
	| "stopped"
	| "failed"
	| "stale";

export type RunnerStatus = {
	kind: RunnerStatusKind;
	label: string;
	variant: "success" | "neutral" | "warning" | "error";
};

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

export type RunnerTodayOutcomes = {
	succeeded: number;
	landedUnverified: number;
	failed: number;
	waitingOnPerson: number;
};

export type RunnerMachineGroup = {
	reporterId: string;
	machineName: string;
	cliVersion?: string;
	runners: DispatcherHealthReport[];
	busyCount: number;
	idleCount: number;
	issueCount: number;
};

export type RunnerQuotaWindow = {
	name: string;
	remainingPercent: number | null;
	usedPercent: number | null;
	resetAt: string | null;
	detail?: string;
};

export type RunnerQuotaSummary = {
	planType: string | null;
	windows: RunnerQuotaWindow[];
};

/**
 * The native agent-host integration names the `thread-host` executor, the way
 * people know the app. It is found like the desktop app finds its target.
 * A lane's report names its own host app and takes precedence.
 */
const THREAD_HOST_NAME =
	Object.values(
		import.meta.glob<string>("../integrations/*/host-name.ts", {
			eager: true,
			import: "THREAD_HOST_NAME",
		}),
	)[0] ?? "Thread host";

/** The agent host app's name, as the runner's integration reports it. */
function threadHostName(lanes: readonly DispatcherHealthReport[]): string {
	for (const lane of lanes)
		if (lane.duty?.hostAppName) return lane.duty.hostAppName;
	return THREAD_HOST_NAME;
}

const EXECUTOR_LABELS: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	opencode: "OpenCode",
	"thread-host": THREAD_HOST_NAME,
	devin: "Devin",
	cursor: "Cursor",
	antigravity: "Antigravity",
	tedi: "Tedi",
	"any-local": "Any agent",
	supervisor: "Background helper",
};

export function runnerExecutorName(executor: string): string {
	return Object.hasOwn(EXECUTOR_LABELS, executor)
		? EXECUTOR_LABELS[executor]!
		: executor;
}

export function runnerDisplayName(lane: DispatcherHealthReport): string {
	const base =
		lane.executor === "thread-host"
			? threadHostName([lane])
			: runnerExecutorName(lane.executor);
	const isScheduledTask =
		lane.duty?.kind === "task" ||
		(!lane.duty && lane.lane === "supervisor-lead");
	return isScheduledTask ? `Scheduled check · ${base}` : base;
}

export function isStaleRunnerReport(
	lane: DispatcherHealthReport,
	now: number,
): boolean {
	const observed = Date.parse(lane.duty?.observedAt ?? lane.observedAt);
	return (
		lane.stale ||
		!Number.isFinite(observed) ||
		now - observed > lane.staleAfterSeconds * 1000
	);
}

/** Tasks a lane reports running; its list names at most three of them. */
export function laneTaskCount(lane: DispatcherHealthReport): number {
	const activity = lane.duty?.activity;
	return Math.max(activity?.currentCount ?? 0, activity?.current.length ?? 0);
}

export function runnerStatus(
	lane: DispatcherHealthReport,
	now: number,
): RunnerStatus {
	if (isStaleRunnerReport(lane, now)) {
		return { kind: "stale", label: "Not reporting", variant: "warning" };
	}
	const duty = lane.duty;
	const activity = duty?.activity;
	const isTask =
		duty?.kind === "task" || (!duty && lane.lane === "supervisor-lead");

	if (duty?.state === "failed") {
		return { kind: "failed", label: "Stopped", variant: "error" };
	}
	if (
		duty?.state === "stopped" ||
		(duty?.kind === "service" && duty.state === "running" && !lane.running) ||
		(!duty && !lane.running)
	) {
		return { kind: "stopped", label: "Stopped", variant: "error" };
	}
	if (duty?.state === "waiting") {
		return {
			kind: "waiting",
			label: isTask ? "Waiting" : "Starting",
			variant: "warning",
		};
	}
	if (duty?.state === "unknown") {
		return { kind: "stale", label: "Not reporting", variant: "warning" };
	}

	if (laneTaskCount(lane) > 0 || isTask) {
		return { kind: "busy", label: "Working", variant: "success" };
	}
	if (activity?.waiting.some((work) => work.reason === "reply")) {
		return { kind: "needs_you", label: "Waiting for you", variant: "warning" };
	}
	return { kind: "idle", label: "Idle", variant: "neutral" };
}

export function formatPhaseLabel(
	phase: "starting" | "working" | "finishing",
): string {
	switch (phase) {
		case "starting":
			return "Starting";
		case "working":
			return "Working";
		case "finishing":
			return "Finishing";
	}
}

export function formatNativeActivityShort(
	activity: NativeProviderActivity,
): string | null {
	switch (activity.state) {
		case "tool_pending":
			return activity.tool ? `Pending ${activity.tool}` : "Tool pending";
		case "tool_running":
			return activity.tool ? `Running ${activity.tool}` : "Tool running";
		case "approval_wait":
			return "Waiting for tool approval";
		case "provider_stall_warning":
			return "Possible stall; monitoring";
		case "provider_stall_stopped":
			return "Stopped after a stall";
		case "provider_stalled":
			return "Stalled; recovering";
		case "provider_waiting":
		case "provider_progress":
			return "Step";
	}
}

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

export function attemptExecutorKey(attempt: WorkAttemptProjection["attempt"]) {
	if (attempt.executorType === "tedi") return "tedi";
	const actor = workActorReference(
		attempt.executorType,
		attempt.executorId,
		attempt.metadata,
		attempt.externalSessionKey,
	);
	return actor.harness ?? attempt.executorId;
}

export function runnerRecentRuns(
	lane: DispatcherHealthReport,
	attempts: readonly WorkAttemptProjection[],
	limit = 8,
): WorkAttemptProjection[] {
	return attempts
		.filter(({ attempt }) => attemptExecutorKey(attempt) === lane.executor)
		.sort((a, b) =>
			(b.attempt.finishedAt ?? b.attempt.startedAt).localeCompare(
				a.attempt.finishedAt ?? a.attempt.startedAt,
			),
		)
		.slice(0, limit);
}

export function runnerTodayOutcomes(
	lane: DispatcherHealthReport,
	attempts: readonly WorkAttemptProjection[],
	now: number,
): RunnerTodayOutcomes {
	const startOfToday = new Date(now);
	startOfToday.setHours(0, 0, 0, 0);
	const todayMs = startOfToday.getTime();

	let succeeded = 0;
	let landedUnverified = 0;
	let failed = 0;
	let waitingAttempts = 0;

	for (const { attempt } of attempts) {
		if (attemptExecutorKey(attempt) !== lane.executor) continue;
		const timestamp = Date.parse(attempt.finishedAt ?? attempt.startedAt);
		if (!Number.isFinite(timestamp) || timestamp < todayMs) continue;

		if (attempt.outcome === "succeeded") {
			succeeded++;
		} else if (attempt.outcome === "landed_unverified") {
			landedUnverified++;
		} else if (
			attempt.outcome === "failed" ||
			attempt.outcome === "expired" ||
			attempt.outcome === "rejected"
		) {
			failed++;
		} else if (attempt.runtimeState === "waiting") {
			waitingAttempts++;
		}
	}

	const replyWaiting =
		lane.duty?.activity?.waiting.filter((w) => w.reason === "reply").length ??
		0;
	const waitingOnPerson = Math.max(
		waitingAttempts,
		lane.duty?.idle?.waitingOnPerson ?? 0,
		replyWaiting,
	);

	return { succeeded, landedUnverified, failed, waitingOnPerson };
}

export function groupRunnersByMachine(
	reports: readonly DispatcherHealthReport[],
	now: number,
): { active: RunnerMachineGroup[]; historical: RunnerMachineGroup[] } {
	const byReporter = new Map<string, DispatcherHealthReport[]>();
	for (const report of reports) {
		const list = byReporter.get(report.reporterId);
		if (list) list.push(report);
		else byReporter.set(report.reporterId, [report]);
	}

	const active: RunnerMachineGroup[] = [];
	const historical: RunnerMachineGroup[] = [];

	for (const [reporterId, machineReports] of byReporter) {
		const freshReports = machineReports.filter(
			(report) => !isStaleRunnerReport(report, now),
		);
		const staleReports = machineReports.filter((report) =>
			isStaleRunnerReport(report, now),
		);
		const machineName =
			machineReports.find((report) => report.machineName)?.machineName ??
			"Unknown machine";
		const cliVersion = machineReports.find(
			(report) => report.cliVersion,
		)?.cliVersion;

		const sortRunners = (list: DispatcherHealthReport[]) =>
			[...list].sort((a, b) => {
				const aStatus = runnerStatus(a, now);
				const bStatus = runnerStatus(b, now);
				const rank = {
					failed: 0,
					stopped: 1,
					busy: 2,
					needs_you: 3,
					waiting: 4,
					idle: 5,
					stale: 6,
				};
				return (
					rank[aStatus.kind] - rank[bStatus.kind] ||
					runnerDisplayName(a).localeCompare(runnerDisplayName(b))
				);
			});

		if (freshReports.length > 0) {
			const sorted = sortRunners(freshReports);
			let busyCount = 0;
			let idleCount = 0;
			let issueCount = 0;
			for (const report of sorted) {
				const status = runnerStatus(report, now);
				if (status.kind === "busy") busyCount++;
				else if (status.kind === "idle") idleCount++;
				else if (status.kind === "failed" || status.kind === "stopped")
					issueCount++;
			}
			active.push({
				reporterId,
				machineName,
				cliVersion: cliVersion ?? undefined,
				runners: sorted,
				busyCount,
				idleCount,
				issueCount,
			});
		}

		if (staleReports.length > 0) {
			historical.push({
				reporterId,
				machineName,
				cliVersion: cliVersion ?? undefined,
				runners: sortRunners(staleReports),
				busyCount: 0,
				idleCount: 0,
				issueCount: 0,
			});
		}
	}

	active.sort((a, b) => a.machineName.localeCompare(b.machineName));
	historical.sort((a, b) => a.machineName.localeCompare(b.machineName));
	return { active, historical };
}

const QUOTA_WINDOW_NAMES: Record<string, string> = {
	five_hour: "5-hour",
	fivehour: "5-hour",
	"5-hour": "5-hour",
	"5h": "5-hour",
	seven_day: "Weekly",
	sevenday: "Weekly",
	weekly: "Weekly",
	"7d": "Weekly",
	seven_day_opus: "Weekly Opus",
	weeklyopus: "Weekly Opus",
	seven_day_sonnet: "Weekly Sonnet",
	weeklysonnet: "Weekly Sonnet",
	seven_day_overage_included: "Weekly extra usage",
	overage: "Extra usage",
	monthly: "Monthly",
};

const QUOTA_MINUTES_NAMES: Record<number, string> = {
	300: "5-hour",
	10080: "Weekly",
	43200: "Monthly",
};

function clampPercent(value: number): number {
	return Math.round(Math.min(100, Math.max(0, value)));
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toIsoReset(value: unknown): string | null {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		const ms = value > 1e12 ? value : value * 1000;
		return new Date(ms).toISOString();
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	return null;
}

function normalizeQuotaWindowName(
	rawName: unknown,
	windowMinutes?: unknown,
): string | null {
	const minutes = finiteNumber(windowMinutes);
	if (minutes !== null && QUOTA_MINUTES_NAMES[minutes]) {
		const prefix =
			typeof rawName === "string" &&
			rawName.trim() &&
			!/^(primary|secondary|five_?hour|seven_?day|weekly|monthly)$/i.test(
				rawName.trim(),
			)
				? rawName.trim()
				: null;
		const span = QUOTA_MINUTES_NAMES[minutes]!;
		if (!prefix) return span;
		return prefix.toLowerCase().includes(span.toLowerCase())
			? prefix
			: `${prefix} ${span}`;
	}
	if (typeof rawName !== "string" || !rawName.trim()) return null;
	const trimmed = rawName.trim();
	const normalizedKey = trimmed.toLowerCase().replace(/\s+/g, "");
	const mapped =
		QUOTA_WINDOW_NAMES[trimmed.toLowerCase()] ??
		QUOTA_WINDOW_NAMES[normalizedKey];
	if (mapped) return mapped;
	return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function parseQuotaWindowRecord(
	raw: Record<string, unknown>,
	fallbackName?: string,
): RunnerQuotaWindow | null {
	const name = normalizeQuotaWindowName(
		raw.name ?? raw.label ?? raw.window ?? fallbackName,
		raw.windowMinutes ?? raw.window_minutes,
	);
	if (!name) return null;

	const rawRemaining = finiteNumber(
		raw.remainingPercent ?? raw.remaining_percent,
	);
	const rawUsed = finiteNumber(raw.usedPercent ?? raw.used_percent);
	const rawUtilization = finiteNumber(raw.utilization);

	let remainingPercent: number | null = null;
	let usedPercent: number | null = null;

	if (rawRemaining !== null) {
		remainingPercent = clampPercent(rawRemaining);
		usedPercent =
			rawUsed !== null ? clampPercent(rawUsed) : 100 - remainingPercent;
	} else if (rawUsed !== null) {
		usedPercent = clampPercent(rawUsed);
		remainingPercent = 100 - usedPercent;
	} else if (rawUtilization !== null) {
		usedPercent = clampPercent(
			rawUtilization <= 1 ? rawUtilization * 100 : rawUtilization,
		);
		remainingPercent = 100 - usedPercent;
	}

	const detail =
		typeof raw.detail === "string" && raw.detail.trim().length > 0
			? raw.detail.trim()
			: undefined;
	if (remainingPercent === null && !detail) return null;

	const resetAt = toIsoReset(
		raw.resetAt ?? raw.resetsAt ?? raw.reset_at ?? raw.resets_at,
	);

	return {
		name,
		remainingPercent,
		usedPercent,
		resetAt,
		...(detail ? { detail } : {}),
	};
}

export function runnerQuotaSummary(
	lane: DispatcherHealthReport,
	attempts: readonly WorkAttemptProjection[] = [],
	now = Date.now(),
): RunnerQuotaSummary | null {
	const laneRecord = lane as unknown as Record<string, unknown>;
	const dutyRecord: Record<string, unknown> = isRecord(lane.duty)
		? lane.duty
		: {};

	const candidates: Record<string, unknown>[] = [];
	const pushCandidate = (value: unknown) => {
		if (isRecord(value)) candidates.push(value);
	};

	for (const container of [laneRecord, dutyRecord]) {
		pushCandidate(container.quota);
		pushCandidate(container.rateLimits);
		pushCandidate(container.rate_limits);
		pushCandidate(container.subscription);
		pushCandidate(container.budget);
		if (isRecord(container.budgets)) {
			pushCandidate(container.budgets[lane.executor]);
		}
	}
	pushCandidate(laneRecord);
	pushCandidate(dutyRecord);

	let planType: string | null = null;
	const windowsByKey = new Map<string, RunnerQuotaWindow>();
	const addWindow = (window: RunnerQuotaWindow | null) => {
		if (!window) return;
		const key = window.name.toLowerCase();
		if (!windowsByKey.has(key)) {
			windowsByKey.set(key, window);
		}
	};

	for (const source of candidates) {
		if (!planType) {
			const rawPlan = source.planType ?? source.plan_type ?? source.plan;
			if (typeof rawPlan === "string" && rawPlan.trim().length > 0) {
				planType = sentenceCase(rawPlan.trim());
			}
		}

		if (Array.isArray(source.windows)) {
			for (const entry of source.windows) {
				if (isRecord(entry)) addWindow(parseQuotaWindowRecord(entry));
			}
		}

		if (isRecord(source.unifiedWindows)) {
			for (const [key, entry] of Object.entries(source.unifiedWindows)) {
				if (isRecord(entry)) addWindow(parseQuotaWindowRecord(entry, key));
			}
		}

		const namedProps: Array<[string, string]> = [
			["fiveHour", "5-hour"],
			["five_hour", "5-hour"],
			["weekly", "Weekly"],
			["sevenDay", "Weekly"],
			["seven_day", "Weekly"],
			["weeklyOpus", "Weekly Opus"],
			["seven_day_opus", "Weekly Opus"],
			["weeklySonnet", "Weekly Sonnet"],
			["seven_day_sonnet", "Weekly Sonnet"],
			["primary", "Primary"],
			["secondary", "Secondary"],
		];
		for (const [prop, fallback] of namedProps) {
			if (isRecord(source[prop])) {
				addWindow(
					parseQuotaWindowRecord(
						source[prop] as Record<string, unknown>,
						fallback,
					),
				);
			}
		}

		if (
			windowsByKey.size === 0 &&
			(finiteNumber(source.remainingPercent ?? source.remaining_percent) !==
				null ||
				finiteNumber(source.usedPercent ?? source.used_percent) !== null)
		) {
			const fallbackName =
				typeof (source.rateLimitType ?? source.rate_limit_type) === "string"
					? String(source.rateLimitType ?? source.rate_limit_type)
					: "Quota";
			addWindow(parseQuotaWindowRecord(source, fallbackName));
		}
	}

	// Enrich from recent settled Attempts carrying native subscription readings whose window has not yet reset.
	const matchingAttempts = attempts
		.filter(({ attempt }) => attemptExecutorKey(attempt) === lane.executor)
		.sort((a, b) =>
			(b.attempt.finishedAt ?? b.attempt.startedAt).localeCompare(
				a.attempt.finishedAt ?? a.attempt.startedAt,
			),
		);

	for (const { attempt } of matchingAttempts) {
		const metadata = isRecord(attempt.metadata) ? attempt.metadata : {};
		const metrics = isRecord(metadata.runnerMetrics)
			? metadata.runnerMetrics
			: {};
		const sub = isRecord(metadata.runnerSubscription)
			? metadata.runnerSubscription
			: isRecord(metrics.subscription)
				? metrics.subscription
				: null;
		if (!sub) continue;
		const after = finiteNumber(sub.after);
		const resetIso = toIsoReset(sub.resetAt);
		if (after === null || !resetIso) continue;
		if (Date.parse(resetIso) <= now) continue;
		const name = normalizeQuotaWindowName(sub.window, sub.windowMinutes);
		if (!name) continue;
		const usedPercent = clampPercent(after);
		addWindow({
			name,
			usedPercent,
			remainingPercent: 100 - usedPercent,
			resetAt: resetIso,
		});
	}

	const windows = [...windowsByKey.values()];
	if (!planType && windows.length === 0) return null;
	return { planType, windows };
}

export function machineRunnerQuotas(
	reports: readonly DispatcherHealthReport[],
	attempts: readonly WorkAttemptProjection[],
	now: number,
) {
	const fresh = reports.filter((report) => !isStaleRunnerReport(report, now));
	const planReadings = fresh.flatMap(({ duty }) => [
		...Object.entries(duty?.planUsage ?? {}),
		...(duty?.providers ?? []).flatMap((provider) =>
			provider.planUsage ? [[provider.id, provider.planUsage] as const] : [],
		),
	]);
	planReadings.sort(([, a], [, b]) => b.observedAt - a.observedAt);

	const quotas = new Map<string, RunnerQuotaSummary>();
	function merge(provider: string, quota: RunnerQuotaSummary) {
		const providerId = provider === "claudeAgent" ? "claude-code" : provider;
		const existing = quotas.get(providerId);
		if (!existing) {
			quotas.set(providerId, quota);
			return;
		}
		existing.planType ??= quota.planType;
		for (const window of quota.windows) {
			if (
				!existing.windows.some(
					({ name }) => name.toLowerCase() === window.name.toLowerCase(),
				)
			) {
				existing.windows.push(window);
			}
		}
	}

	for (const [provider, reading] of planReadings) {
		const windows = reading.windows.flatMap((entry) => {
			const window = parseQuotaWindowRecord({
				...entry,
				windowMinutes: entry.durationMinutes,
			});
			return window ? [window] : [];
		});
		if (windows.length > 0) {
			merge(provider, { planType: reading.plan ?? null, windows });
		}
	}

	for (const report of fresh.sort((a, b) =>
		b.observedAt.localeCompare(a.observedAt),
	)) {
		const hasProviderReading = report.duty?.providers?.some(
			({ planUsage }) => planUsage,
		);
		const quota = runnerQuotaSummary(
			report,
			hasProviderReading ? [] : attempts,
			now,
		);
		if (quota) merge(report.executor, quota);
	}

	return quotas;
}

/** Provider ids whose reported name is the company rather than the tool. */
const TOOL_NAMES: Record<string, string> = {
	claudeAgent: "Claude Code",
	"claude-code": "Claude Code",
};

/** Agents that host whichever tool Tedix picks for each task. */
const HOSTING_EXECUTORS = new Set(["thread-host", "any-local"]);

/** One running task of an agent host, run by its own tool. */
export type HostedSession = {
	key: string;
	workItem: { id: string; title?: string };
	tool: string;
	/** Agent host that runs it; its sessions are named after the host. */
	host?: string;
	startedAt?: string;
	observedAt: string;
};

type LaneWork = NonNullable<
	NonNullable<DispatcherHealthReport["duty"]>["activity"]
>["current"][number];

/** A host's tasks that no named session accounts for. */
export type UnmatchedLaneTasks = { current: LaneWork[]; count: number };

export type ComputerAgentRow =
	| {
			kind: "lane";
			key: string;
			name: string;
			lane: DispatcherHealthReport;
			/** Set when some of the host's tasks are shown as sessions. */
			unmatched?: UnmatchedLaneTasks;
	  }
	| { kind: "session"; key: string; name: string; session: HostedSession };

function sessionProvider(attempt: WorkAttemptProjection["attempt"]) {
	const metadata = isRecord(attempt.metadata) ? attempt.metadata : {};
	const routing = isRecord(metadata.routing) ? metadata.routing : {};
	if (
		typeof routing.executor !== "string" ||
		!HOSTING_EXECUTORS.has(routing.executor)
	)
		return null;
	const provider =
		typeof routing.modelProvider === "string" && routing.modelProvider
			? routing.modelProvider
			: typeof routing.providerKey === "string"
				? routing.providerKey.split("/")[0]
				: null;
	return {
		executor: routing.executor,
		provider: provider || null,
		machineName:
			typeof metadata.machineName === "string" ? metadata.machineName : null,
	};
}

/**
 * A host report owns its sessions. Running Attempts enrich them and provide
 * a fallback for older reports. Tasks without a named session stay visible.
 */
export function computerAgentRows(
	group: RunnerMachineGroup,
	running: readonly WorkAttemptProjection[],
	now: number,
): ComputerAgentRow[] {
	// Any reporting host can carry a session: a fresh idle report may not
	// have caught up with an Attempt that already started on this computer.
	const hosts = group.runners.filter(
		(lane) =>
			HOSTING_EXECUTORS.has(lane.executor) &&
			["busy", "idle", "needs_you"].includes(runnerStatus(lane, now).kind),
	);
	const labels = new Map(
		group.runners.flatMap((lane) =>
			(lane.duty?.providers ?? []).map(({ id, name }) => [id, name] as const),
		),
	);
	const toolName = (provider: string) =>
		(Object.hasOwn(TOOL_NAMES, provider) ? TOOL_NAMES[provider] : undefined) ??
		labels.get(provider) ??
		runnerExecutorName(provider);
	const live = running.filter(
		({ attempt }) =>
			attempt.runtimeState === "running" &&
			(!attempt.expiresAt || Date.parse(attempt.expiresAt) > now),
	);
	const byAttempt = new Map(live.map(({ attempt }) => [attempt.id, attempt]));
	const reportedWork = new Set<string>();
	const owned = new Map(hosts.map((lane) => [lane, [] as HostedSession[]]));
	for (const lane of hosts) {
		for (const ref of lane.duty?.activity?.hostedSessions ?? []) {
			reportedWork.add(ref.id);
			const attempt = ref.attemptId ? byAttempt.get(ref.attemptId) : undefined;
			owned.get(lane)!.push({
				key: `session:${ref.attemptId ?? `${lane.reporterId}:${lane.lane}:${ref.id}`}`,
				workItem: ref,
				tool: toolName(ref.provider),
				host: lane.executor,
				startedAt: attempt?.startedAt,
				observedAt: lane.observedAt,
			});
		}
	}

	const legacyHosts = hosts.filter(
		(lane) => !lane.duty?.activity?.hostedSessions,
	);
	const unplaced: HostedSession[] = [];
	// Sessions the host report does not count yet; they never reduce its
	// unlisted-task count, so a later report that counts them is not doubled.
	const uncounted = new Set<HostedSession>();
	for (const { attempt, workItem } of live) {
		if (reportedWork.has(workItem.id)) continue;
		const source = sessionProvider(attempt);
		if (!source?.provider || source.machineName !== group.machineName) continue;
		const session: HostedSession = {
			key: `session:${attempt.id}`,
			workItem,
			tool: toolName(source.provider),
			host: source.executor,
			startedAt: attempt.startedAt,
			observedAt: attempt.heartbeatAt ?? attempt.startedAt,
		};
		const host = hosts.find((lane) =>
			lane.duty?.activity?.current.some(
				(work) => work.id === session.workItem.id,
			),
		);
		if (host) owned.get(host)!.push(session);
		else if (legacyHosts.length > 0) unplaced.push(session);
		else {
			const fallback =
				hosts.find((lane) => lane.executor === source.executor) ?? hosts[0];
			if (fallback) {
				uncounted.add(session);
				owned.get(fallback)!.push(session);
			}
		}
	}
	// Older reports list at most three task IDs and no sessions, so an
	// unlisted session may belong to any of them. It still runs on this
	// computer: show it, and count it against one host's unlisted tasks so
	// the host's leftover row does not count it again.
	for (const lane of legacyHosts) {
		const room =
			laneTaskCount(lane) - (lane.duty?.activity?.current.length ?? 0);
		if (room > 0) owned.get(lane)!.push(...unplaced.splice(0, room));
	}
	// A report that has not caught up with a session cannot count it either.
	if (unplaced.length > 0) {
		for (const session of unplaced) uncounted.add(session);
		owned.get(legacyHosts[0]!)!.push(...unplaced);
	}

	type Entry =
		| {
				kind: "lane";
				lane: DispatcherHealthReport;
				base: string;
				unmatched?: UnmatchedLaneTasks;
		  }
		| { kind: "session"; session: HostedSession; base: string };
	const entries: Entry[] = [];
	const hostName = threadHostName(group.runners);
	const pushSessions = (list: readonly HostedSession[]) => {
		for (const session of list)
			entries.push({
				kind: "session",
				session,
				base:
					session.host === "thread-host"
						? `${hostName} · ${session.tool}`
						: session.tool,
			});
	};
	for (const lane of group.runners) {
		const base = runnerDisplayName(lane);
		const own = owned.get(lane);
		if (!own) {
			entries.push({ kind: "lane", lane, base });
			continue;
		}
		pushSessions(own);
		const count =
			laneTaskCount(lane) - own.filter((s) => !uncounted.has(s)).length;
		if (own.length === 0 && count <= 0) {
			entries.push({ kind: "lane", lane, base });
		} else if (count > 0) {
			const shown = new Set(own.map((session) => session.workItem.id));
			entries.push({
				kind: "lane",
				lane,
				base,
				unmatched: {
					current: (lane.duty?.activity?.current ?? []).filter(
						(work) => !shown.has(work.id),
					),
					count,
				},
			});
		}
	}
	// A standing agent keeps the plain name; sessions of the same tool are
	// numbered after it, then any further hosts of the same app.
	const isHost = (entry: Entry) =>
		entry.kind === "lane" && HOSTING_EXECUTORS.has(entry.lane.executor);
	const numbered = [
		...entries.filter((entry) => entry.kind === "lane" && !isHost(entry)),
		...entries
			.filter((entry) => entry.kind === "session")
			.sort(({ session: a }, { session: b }) => a.key.localeCompare(b.key)),
		...entries.filter(isHost),
	];
	const seen = new Map<string, number>();
	const names = new Map<Entry, string>();
	for (const entry of numbered) {
		const count = (seen.get(entry.base) ?? 0) + 1;
		seen.set(entry.base, count);
		names.set(
			entry,
			count === 1
				? entry.base
				: entry.kind === "session"
					? `${entry.base} · session ${count}`
					: `${entry.base} · ${count}`,
		);
	}
	return entries.map((entry) => {
		const name = names.get(entry) ?? entry.base;
		return entry.kind === "lane"
			? {
					kind: "lane",
					key: `${entry.lane.reporterId}:${entry.lane.lane}`,
					name,
					lane: entry.lane,
					...(entry.unmatched ? { unmatched: entry.unmatched } : {}),
				}
			: {
					kind: "session",
					key: entry.session.key,
					name,
					session: entry.session,
				};
	});
}

/** Agents a person works with; the background helper only keeps them running. */
export function isAgentLane(lane: DispatcherHealthReport): boolean {
	return lane.executor !== "supervisor";
}
