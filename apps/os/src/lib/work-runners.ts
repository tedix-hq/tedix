import type {
	DispatcherHealthReport,
	NativeProviderActivity,
} from "@tedix/api-contract/schemas/dispatcher-health";
import type { WorkAttemptProjectionSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import type * as z from "zod";
import { workActorReference } from "@/lib/work-actor";
import { runnerDisplayName } from "./runner-names";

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
			reporterId;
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
