import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { describe, expect, it } from "vite-plus/test";
import {
	computerAgentRows,
	formatSkipDetail,
	groupRunnerProblems,
	groupRunnersByMachine,
	parseSkipReason,
	runnerQuotaSummary,
	runnerRecentRuns,
	runnerStatus,
	runnerTodayOutcomes,
	summarizeRunnerSkips,
	type WorkAttemptProjection,
} from "./work-runners";
import { summarizeRunnersNow } from "./runners-now";

const NOW = Date.parse("2026-11-28T16:37:00.000Z");

it("groups exchange 502 and memory failures once across affected runners with the first start", () => {
	const reports = [
		makeReport({
			executor: "devin",
			topReason: {
				reason: "External-agent session exchange failed (502): Bad Gateway",
				count: 655,
			},
		}),
		makeReport({
			executor: "codex",
			machineName: undefined,
			topReason: { reason: "Worker exceeded memory limit", count: 1701 },
		}),
	];
	reports[0]!.duty!.problemSince = "2026-11-28T10:00:00.000Z";
	reports[1]!.duty!.problemSince = "2026-11-28T10:01:00.000Z";
	const groups = groupRunnerProblems(reports, NOW);
	expect(groups).toHaveLength(1);
	expect(groups[0]).toMatchObject({ id: "shared_server", count: 2 });
	expect(groups[0]!.description).toContain("Devin (Dev MacBook)");
	expect(groups[0]!.description).toContain("Codex (Unknown machine)");
	expect(groups[0]!.description).not.toContain(reports[1]!.reporterId);
	expect(groups[0]!.description).toContain("Started 2026-11-28T10:00:00.000Z");
});

it("keeps six-failure not_before waits against tasks even when the detail mentions server errors", () => {
	const report = makeReport();
	const reason =
		'Error: Admission not ready: [{"code":"not_before","detail":"Failed 6 times in a row on this task version: Worker exceeded memory limit; waiting on a person. Recheck later."}]';
	report.topReason = { reason, count: 1701 };
	report.duty!.skips!.entries = [
		{
			workItemId: "11111111-1111-4111-8111-111111111111",
			reason,
			since: report.observedAt,
		},
	];
	expect(parseSkipReason(reason).category).toBe("parked");
	expect(groupRunnerProblems([report], NOW).map((g) => g.id)).toEqual([
		"parked_failures",
	]);
	expect(runnerStatus(report, NOW).kind).toBe("idle");
});

it("groups runner sign-in faults separately from task approval errors", () => {
	const report = makeReport({
		topReason: {
			reason:
				"External-agent session exchange failed (401): Session exchange rejected",
			count: 2,
		},
	});
	expect(groupRunnerProblems([report], NOW)[0]?.id).toBe("shared_sign_in");
	report.topReason = { reason: "Approval was already used", count: 20 };
	expect(groupRunnerProblems([report], NOW)).toEqual([]);
	expect(runnerStatus(report, NOW).kind).toBe("idle");
});

function makeReport(
	overrides: Partial<DispatcherHealthReport> = {},
): DispatcherHealthReport {
	return {
		reporterId: "machine-1",
		machineName: "Dev MacBook",
		cliVersion: "0.38.3",
		executor: "codex",
		lane: "lane-codex",
		running: true,
		observedAt: "2026-11-28T16:36:30.000Z",
		reportedAt: "2026-11-28T16:36:35.000Z",
		lastAdmissionAt: "2026-11-28T16:30:00.000Z",
		topReason: null,
		duty: {
			id: "lane-codex",
			kind: "service",
			state: "running",
			observedAt: "2026-11-28T16:36:25.000Z",
			lastRunAt: "2026-11-28T14:00:00.000Z",
			lastExitAt: null,
			lastExitCode: null,
			lastExecutor: "codex",
			restartsLastHour: 0,
			retryAt: null,
			lastProblem: null,
			problemSince: null,
			activity: {
				current: [],
				currentCount: 0,
				waiting: [],
				nextCheckAt: "2026-11-28T16:37:30.000Z",
				lastCompleted: null,
			},
			idle: {
				observedAt: "2026-11-28T16:36:20.000Z",
				held: 0,
				waitingOnPerson: 0,
				noCoordinator: 0,
				other: 0,
				complete: true,
			},
			skips: {
				observedAt: "2026-11-28T16:36:20.000Z",
				entries: [],
			},
		},
		ageSeconds: 30,
		staleAfterSeconds: 300,
		stale: false,
		...overrides,
	};
}

describe("parseSkipReason", () => {
	it("extracts explicit coordinator hold reasons", () => {
		expect(
			parseSkipReason("Coordinator hold: Waiting for verified parity"),
		).toEqual({
			category: "coordinator_hold",
			badgeLabel: "Paused",
			detail: "Waiting for verified parity",
			explicitHoldReason: "Waiting for verified parity",
		});

		expect(parseSkipReason("Coordinator hold")).toEqual({
			category: "coordinator_hold",
			badgeLabel: "Paused",
			detail: "Paused until Tedix assigns it",
			explicitHoldReason: undefined,
		});
	});

	it("extracts readable details from Admission not ready JSON payloads", () => {
		const parsed = parseSkipReason(
			'Error: Admission not ready: [{"code":"approval_blocked","detail":"Approval risk:high is missing"}]',
		);
		expect(parsed.category).toBe("approval");
		expect(parsed.detail).toBe("Approval risk:high is missing");
	});

	it("removes literal <time> placeholders for both typed retryAt and older reports", () => {
		const detail =
			"Failed 6 times in a row on this task version. Recheck at <time>; revising the task wakes it sooner.";
		const withRetry = formatSkipDetail(detail, "2026-11-28T18:00:00.000Z");
		expect(withRetry).toBe(
			"Failed 6 times in a row on this task version. Revising the task wakes it sooner.",
		);
		expect(withRetry).not.toContain("<time>");

		const withoutRetry = formatSkipDetail(detail, null);
		expect(withoutRetry).toBe(
			"Failed 6 times in a row on this task version. Recheck time not reported by runner; revising the task wakes it sooner.",
		);
		expect(withoutRetry).not.toContain("<time>");
	});
});

describe("summarizeRunnerSkips", () => {
	it("distinguishes a 20-item sample from larger idle totals on older and current reports", () => {
		const entries = Array.from({ length: 20 }, (_, i) => ({
			workItemId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
			reason: "Work has no ready coordinator selection",
			since: "2026-11-28T16:30:00.000Z",
		}));
		const olderReport = makeReport({
			duty: {
				...makeReport().duty!,
				idle: {
					observedAt: "2026-11-28T16:36:20.000Z",
					held: 0,
					waitingOnPerson: 0,
					noCoordinator: 23,
					other: 5,
					complete: true,
				},
				skips: {
					observedAt: "2026-11-28T16:36:20.000Z",
					entries,
				},
			},
		});
		const summary = summarizeRunnerSkips(olderReport);
		expect(summary).toMatchObject({
			sampleCount: 20,
			totalCount: 28,
			idleTotal: 28,
			isSampled: true,
			sampleLabel: "Showing 20 of 28 skipped tasks",
			rowBadgeLabel: "Skipped 28 tasks",
			idleBreakdown: ["23 not assigned yet", "5 other"],
		});
	});
});

describe("groupRunnerProblems", () => {
	it("returns no problems for healthy idle runners", () => {
		expect(groupRunnerProblems([makeReport()], NOW)).toEqual([]);
	});

	it("groups open questions, explicit coordinator holds, and stopped runners with clearing actions", () => {
		const codex = makeReport({
			executor: "codex",
			lane: "lane-codex",
			duty: {
				...makeReport().duty!,
				idle: {
					observedAt: "2026-11-28T16:36:20.000Z",
					held: 1,
					waitingOnPerson: 3,
					noCoordinator: 0,
					other: 0,
					complete: true,
				},
				skips: {
					observedAt: "2026-11-28T16:36:20.000Z",
					entries: [
						{
							workItemId: "11111111-1111-4111-8111-111111111111",
							reason: "Coordinator hold: Waiting for verified parity",
							since: "2026-11-28T16:30:00.000Z",
						},
						{
							workItemId: "22222222-2222-4222-8222-222222222222",
							reason:
								"Existing Interaction has no verified resolving human response",
							since: "2026-11-28T16:31:00.000Z",
						},
					],
				},
			},
		});
		const stopped = makeReport({
			executor: "claude-code",
			lane: "lane-claude",
			running: false,
			duty: {
				...makeReport().duty!,
				id: "lane-claude",
				state: "stopped",
			},
		});

		const problems = groupRunnerProblems([codex, stopped], NOW);
		expect(problems.map((p) => p.id)).toEqual([
			"runner_down",
			"waiting_on_person",
			"coordinator_hold",
		]);
		expect(problems[1]).toMatchObject({
			title: "3 tasks waiting for you",
			actionLabel: "Answer 3 open questions",
			actionHref: "/work?tab=needs-you&type=questions",
		});
		expect(problems[2]).toMatchObject({
			title: "1 task paused by Tedix",
			actionLabel: "Review paused work",
			actionHref: "/work?tab=in-progress",
		});
		expect(problems[2]?.description).toContain("Waiting for verified parity");
	});
});

describe("summarizeRunnersNow", () => {
	it("says runners take Work only when one can pick it up, and names the next action", () => {
		const healthy = summarizeRunnersNow([makeReport()], NOW);
		expect(healthy).toMatchObject({
			state: "taking",
			variant: "default",
			action: null,
			otherProblems: [],
		});

		// A runner that reports as idle still fails every pickup on a server fault.
		const faulted = makeReport({
			topReason: {
				reason: "Worker exceeded memory limit on lane agent_abc",
				count: 40,
			},
		});
		expect(summarizeRunnersNow([faulted], NOW)).toMatchObject({
			state: "not_taking",
			variant: "error",
			description: "See what the Tedix server problem is and when it started.",
			leadProblemId: "shared_server",
			action: { label: "See details", href: "/work?tab=in-progress" },
			otherProblems: [],
		});

		const stopped = makeReport({
			executor: "claude-code",
			lane: "lane-claude",
			running: false,
			duty: { ...makeReport().duty!, id: "lane-claude", state: "stopped" },
		});
		const asked = makeReport({
			duty: {
				...makeReport().duty!,
				idle: { ...makeReport().duty!.idle!, waitingOnPerson: 2 },
			},
		});
		const mixed = summarizeRunnersNow([asked, stopped], NOW);
		expect(mixed).toMatchObject({
			state: "taking",
			variant: "default",
			leadProblemId: "runner_down",
			action: { label: "Check setup", href: "/install" },
		});
		expect(mixed.otherProblems.map((problem) => problem.id)).toEqual([
			"waiting_on_person",
		]);
	});

	it("does not claim a state when no runner is set up or none has reported recently", () => {
		expect(summarizeRunnersNow([], NOW)).toMatchObject({
			state: "none",
			action: { href: "/install" },
		});
		const stale = makeReport({ stale: true });
		expect(summarizeRunnersNow([stale], NOW)).toMatchObject({
			state: "unknown",
			variant: "alert",
			leadProblemId: "stale_runners",
			otherProblems: [],
			lastReportedAt: stale.duty!.observedAt,
		});
	});
});

describe("runnerStatus and outcomes", () => {
	it("distinguishes busy and idle runners and aggregates today's outcomes", () => {
		const busy = makeReport({
			executor: "opencode",
			lane: "lane-opencode",
			duty: {
				...makeReport().duty!,
				id: "lane-opencode",
				activity: {
					current: [
						{
							id: "33333333-3333-4333-8333-333333333333",
							title: "Build Runners page",
							phase: "working",
							nativeActivity: {
								state: "tool_running",
								tool: "edit",
								observedAt: "2026-11-28T16:36:45.000Z",
							},
						},
					],
					currentCount: 2,
					waiting: [],
					nextCheckAt: null,
					lastCompleted: null,
				},
			},
		});
		const idle = makeReport({ executor: "tedi", lane: "lane-tedi" });

		expect(runnerStatus(busy, NOW)).toMatchObject({
			kind: "busy",
			label: "Working",
		});
		expect(runnerStatus(idle, NOW)).toMatchObject({
			kind: "idle",
			label: "Idle",
		});

		const grouped = groupRunnersByMachine([idle, busy], NOW);
		expect(grouped.active).toHaveLength(1);
		expect(grouped.active[0]?.busyCount).toBe(1);
		expect(grouped.active[0]?.idleCount).toBe(1);

		const makeAttempt = (
			id: string,
			outcome: WorkAttemptProjection["attempt"]["outcome"],
			runtimeState: WorkAttemptProjection["attempt"]["runtimeState"],
			finishedAt: string | null,
		): WorkAttemptProjection => ({
			attempt: {
				id,
				orgId: "00000000-0000-4000-8000-000000000001",
				workItemId: "33333333-3333-4333-8333-333333333333",
				executorType: "external_agent",
				executorId: "opencode",
				executorSessionId: null,
				externalSessionKey: "opencode:ses_1",
				runtimeState,
				outcome,
				runId: null,
				admissionId: null,
				attemptNumber: 1,
				startedAt: "2026-11-28T15:00:00.000Z",
				heartbeatAt: "2026-11-28T15:10:00.000Z",
				expiresAt: null,
				finishedAt,
				summary: "Completed check",
				metadata: { agentHarness: "opencode" },
			},
			workItem: {
				id: "33333333-3333-4333-8333-333333333333",
				title: "Build Runners page",
				disposition: "accepted",
				workKind: "coding",
				riskLevel: "medium",
				priority: "high",
				projectId: null,
				accountableOwnerType: null,
				accountableOwnerId: null,
			},
		});

		const attempts = [
			makeAttempt(
				"aaaa0000-0000-4000-8000-000000000001",
				"succeeded",
				"finished",
				"2026-11-28T15:10:00.000Z",
			),
			makeAttempt(
				"aaaa0000-0000-4000-8000-000000000002",
				"landed_unverified",
				"finished",
				"2026-11-28T15:20:00.000Z",
			),
			makeAttempt(
				"aaaa0000-0000-4000-8000-000000000003",
				"failed",
				"failed",
				"2026-11-28T15:30:00.000Z",
			),
			makeAttempt(
				"aaaa0000-0000-4000-8000-000000000004",
				null,
				"waiting",
				null,
			),
		];

		expect(runnerTodayOutcomes(busy, attempts, NOW)).toEqual({
			succeeded: 1,
			landedUnverified: 1,
			failed: 1,
			waitingOnPerson: 1,
		});
		expect(runnerRecentRuns(busy, attempts)).toHaveLength(4);
	});
});

describe("runnerQuotaSummary", () => {
	it("extracts 5-hour and Weekly headroom and reset times from runner quota windows and active subscription attempts", () => {
		const reset5h = "2026-11-28T19:37:00.000Z";
		const resetWeekly = "2026-12-03T16:37:00.000Z";
		const claude = {
			...makeReport({ executor: "claude-code", lane: "lane-claude" }),
			quota: {
				planType: "max",
				fiveHour: { usedPercent: 18, resetsAt: reset5h },
				weekly: { utilization: 0.92, resetsAt: resetWeekly },
			},
		} as unknown as DispatcherHealthReport;

		expect(runnerQuotaSummary(claude, [], NOW)).toEqual({
			planType: "Max",
			windows: [
				{
					name: "5-hour",
					usedPercent: 18,
					remainingPercent: 82,
					resetAt: reset5h,
				},
				{
					name: "Weekly",
					usedPercent: 92,
					remainingPercent: 8,
					resetAt: resetWeekly,
				},
			],
		});

		const codex = makeReport({ executor: "codex", lane: "lane-codex" });
		const activeWindowReset = NOW + 4 * 86_400_000;
		const expiredWindowReset = NOW - 60_000;
		const attempts: WorkAttemptProjection[] = [
			{
				attempt: {
					id: "bbbb0000-0000-4000-8000-000000000001",
					orgId: "00000000-0000-4000-8000-000000000001",
					workItemId: "33333333-3333-4333-8333-333333333333",
					executorType: "external_agent",
					executorId: "codex",
					executorSessionId: null,
					externalSessionKey: "codex:ses_1",
					runtimeState: "finished",
					outcome: "succeeded",
					runId: null,
					admissionId: null,
					attemptNumber: 1,
					startedAt: "2026-11-28T16:00:00.000Z",
					heartbeatAt: "2026-11-28T16:10:00.000Z",
					expiresAt: null,
					finishedAt: "2026-11-28T16:10:00.000Z",
					summary: "Done",
					metadata: {
						agentHarness: "codex",
						runnerSubscription: {
							window: "Weekly",
							windowMinutes: 10080,
							monthlyPriceUsd: 200,
							resetAt: activeWindowReset,
							before: 30,
							after: 36,
							beforeAt: NOW - 600_000,
							afterAt: NOW - 300_000,
						},
					},
				},
				workItem: {
					id: "33333333-3333-4333-8333-333333333333",
					title: "Task",
					disposition: "completed",
					workKind: "coding",
					riskLevel: "low",
					priority: "normal",
					projectId: null,
					accountableOwnerType: null,
					accountableOwnerId: null,
				},
			},
			{
				attempt: {
					id: "bbbb0000-0000-4000-8000-000000000002",
					orgId: "00000000-0000-4000-8000-000000000001",
					workItemId: "33333333-3333-4333-8333-333333333333",
					executorType: "external_agent",
					executorId: "codex",
					executorSessionId: null,
					externalSessionKey: "codex:ses_0",
					runtimeState: "finished",
					outcome: "succeeded",
					runId: null,
					admissionId: null,
					attemptNumber: 1,
					startedAt: "2026-11-28T10:00:00.000Z",
					heartbeatAt: "2026-11-28T10:10:00.000Z",
					expiresAt: null,
					finishedAt: "2026-11-28T10:10:00.000Z",
					summary: "Earlier window",
					metadata: {
						agentHarness: "codex",
						runnerSubscription: {
							window: "5-hour",
							windowMinutes: 300,
							monthlyPriceUsd: 200,
							resetAt: expiredWindowReset,
							before: 80,
							after: 95,
							beforeAt: NOW - 25_000_000,
							afterAt: NOW - 24_000_000,
						},
					},
				},
				workItem: {
					id: "33333333-3333-4333-8333-333333333333",
					title: "Task",
					disposition: "completed",
					workKind: "coding",
					riskLevel: "low",
					priority: "normal",
					projectId: null,
					accountableOwnerType: null,
					accountableOwnerId: null,
				},
			},
		];

		expect(runnerQuotaSummary(codex, attempts, NOW)).toEqual({
			planType: null,
			windows: [
				{
					name: "Weekly",
					usedPercent: 36,
					remainingPercent: 64,
					resetAt: new Date(activeWindowReset).toISOString(),
				},
			],
		});
	});
});

it("keeps a running Codex session on a fresh idle host report", () => {
	const host = makeReport({ executor: "thread-host", lane: "lane-host" });
	const group = groupRunnersByMachine([host], NOW).active[0]!;
	const running = [
		{
			attempt: {
				id: "attempt-1",
				runtimeState: "running",
				startedAt: "2026-11-28T16:30:00.000Z",
				expiresAt: "2026-11-28T17:30:00.000Z",
				metadata: {
					machineName: "Dev MacBook",
					routing: { executor: "thread-host", modelProvider: "codex" },
				},
			},
			workItem: { id: "work-1", title: "Fix it" },
		},
	] as unknown as WorkAttemptProjection[];
	const rows = computerAgentRows(group, running, NOW);
	expect(rows.map((row) => row.kind)).toEqual(["session"]);
});
