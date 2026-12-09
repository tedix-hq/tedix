// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ComputersPage } from "./computers-page";
import { runnerExecutorName } from "@/lib/work-runners";

const HOST = runnerExecutorName("thread-host");

const api = vi.hoisted(() => ({
	listHealth: vi.fn(),
	listAttempts: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		dispatcherHealth: { list: api.listHealth },
		workItems: { listAttemptProjection: api.listAttempts },
	},
}));

vi.mock("@tanstack/react-router", () => ({
	Link: ({
		to,
		children,
		...props
	}: {
		to: string;
		children?: React.ReactNode;
	}) => (
		<a href={to} {...props}>
			{children}
		</a>
	),
}));

const roots: Root[] = [];
const containers: HTMLElement[] = [];

afterEach(() => {
	while (roots.length) {
		const root = roots.pop()!;
		act(() => root.unmount());
	}
	while (containers.length) {
		containers.pop()!.remove();
	}
	api.listHealth.mockReset();
	api.listAttempts.mockReset();
});

async function renderPage() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	containers.push(container);
	const root = createRoot(container);
	roots.push(root);
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<ComputersPage />
			</QueryClientProvider>,
		);
	});
	await vi.waitFor(async () => {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(container.querySelector('[aria-busy="true"]')).toBeNull();
	});
	return container;
}

const nowIso = new Date().toISOString();

const busyReport: DispatcherHealthReport = {
	reporterId: "host-1",
	machineName: "Studio Mac",
	cliVersion: "0.38.3",
	executor: "opencode",
	lane: "lane-opencode",
	running: true,
	observedAt: nowIso,
	reportedAt: nowIso,
	lastAdmissionAt: nowIso,
	topReason: null,
	duty: {
		id: "lane-opencode",
		kind: "service",
		state: "running",
		observedAt: nowIso,
		lastRunAt: nowIso,
		lastExitAt: null,
		lastExitCode: null,
		lastExecutor: "opencode",
		restartsLastHour: 0,
		retryAt: null,
		lastProblem: null,
		problemSince: null,
		activity: {
			current: [
				{
					id: "7226ce95-11c5-49c0-826a-f684fe7a8cc0",
					title: "Deliver the Computers view",
					phase: "working",
					nativeActivity: {
						state: "tool_running",
						tool: "edit",
						observedAt: nowIso,
					},
				},
			],
			currentCount: 1,
			waiting: [],
			nextCheckAt: null,
			lastCompleted: null,
		},
		idle: {
			observedAt: nowIso,
			held: 1,
			waitingOnPerson: 2,
			noCoordinator: 0,
			other: 0,
			complete: true,
		},
		skips: {
			observedAt: nowIso,
			entries: [
				{
					workItemId: "11111111-1111-4111-8111-111111111111",
					reason: "Coordinator hold: Waiting for verified parity",
					since: nowIso,
				},
			],
		},
	},
	ageSeconds: 5,
	staleAfterSeconds: 300,
	stale: false,
};

const idleReport: DispatcherHealthReport = {
	...busyReport,
	executor: "tedi",
	lane: "lane-tedi",
	lastAdmissionAt: null,
	duty: {
		...busyReport.duty!,
		id: "lane-tedi",
		lastExecutor: "tedi",
		activity: {
			current: [],
			currentCount: 0,
			waiting: [],
			nextCheckAt: null,
			lastCompleted: null,
		},
		idle: {
			observedAt: nowIso,
			held: 0,
			waitingOnPerson: 0,
			noCoordinator: 0,
			other: 0,
			complete: true,
		},
		skips: {
			observedAt: nowIso,
			entries: [],
		},
	},
};

describe("ComputersPage", () => {
	it("opens on a plain headline, renders busy and idle agents without fillers and opens details", async () => {
		api.listHealth.mockResolvedValue({
			reportedAt: nowIso,
			data: [busyReport, idleReport],
		});
		api.listAttempts.mockResolvedValue({
			data: [],
			nextCursor: null,
			hasMore: false,
		});

		const container = await renderPage();
		const text = container.textContent ?? "";

		expect(
			container.querySelector("[data-computers-headline]")?.textContent,
		).toBe("1 computer · 1 agent working on 1 task");
		expect(text).toContain("OpenCode");
		expect(text).toContain("Deliver the Computers view");
		expect(text).toContain("Tedi");
		expect(text).toContain("Idle");
		expect(text).not.toContain("Not reported");
		expect(text).not.toContain("Provider progress not reported");
		expect(text).not.toContain("Next check not reported");

		const opencodeRow = container.querySelector(
			'[data-runner-row="lane-opencode"]',
		);
		const rowToggles = opencodeRow?.querySelectorAll("button[aria-expanded]");
		expect(rowToggles).toHaveLength(1);
		const toggle = rowToggles?.[0] as HTMLButtonElement;
		expect(toggle.getAttribute("aria-label")).toBe("Show details for OpenCode");
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.textContent).toContain("OpenCode");
		await act(async () => {
			toggle.click();
		});
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(toggle.getAttribute("aria-label")).toBe("Hide details for OpenCode");

		const detail = container.querySelector(
			'[data-runner-details="lane-opencode"]',
		);
		expect(toggle.getAttribute("aria-controls")).toBe(detail?.id);
		expect(detail?.textContent).toContain("Paused");
		expect(detail?.textContent).toContain("Waiting for verified parity");
		expect(detail?.textContent).toContain("Totals (3):");
		expect(detail?.textContent).toContain("Showing 1 of 3 skipped tasks");
		expect(text).not.toMatch(
			/runner|passed on|held|coordinator|other activity|agent host/i,
		);
	});

	it("renders typed retry times for parked skips, handles older reports without <time>, and separates sample from totals", async () => {
		const retryAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
		const parkedReason =
			'Error: Admission not ready: [{"code":"not_before","detail":"Failed 6 times in a row on this task version. Recheck at <time>; revising the task wakes it sooner."}]';
		const currentReport: DispatcherHealthReport = {
			...busyReport,
			duty: {
				...busyReport.duty!,
				idle: {
					observedAt: nowIso,
					held: 0,
					waitingOnPerson: 0,
					noCoordinator: 23,
					other: 5,
					complete: true,
				},
				skips: {
					observedAt: nowIso,
					total: 28,
					entries: [
						{
							workItemId: "44444444-4444-4444-8444-444444444444",
							reason: parkedReason,
							since: nowIso,
							retryAt,
						},
						{
							workItemId: "55555555-5555-4555-8555-555555555555",
							reason: parkedReason,
							since: nowIso,
						},
					],
				},
			},
		};
		api.listHealth.mockResolvedValue({
			reportedAt: nowIso,
			data: [currentReport],
		});
		api.listAttempts.mockResolvedValue({
			data: [],
			nextCursor: null,
			hasMore: false,
		});

		const container = await renderPage();
		const row = container.querySelector('[data-runner-row="lane-opencode"]');
		expect(row?.textContent).toContain("Skipped 28 tasks");

		const toggle = container.querySelector<HTMLButtonElement>(
			'button[aria-label="Show details for OpenCode"]',
		);
		await act(async () => {
			toggle!.click();
		});

		const detail = container.querySelector(
			'[data-runner-details="lane-opencode"]',
		);
		const text = detail?.textContent ?? "";
		expect(text).toContain("Totals (28):");
		expect(text).toContain("23 not assigned yet");
		expect(text).toContain("5 other");
		expect(text).toContain("Showing 2 of 28 skipped tasks");
		expect(text).toContain("Retry in 2h");
		expect(text).toContain("Recheck time not reported by runner");
		expect(text).not.toContain("<time>");
		expect(detail?.querySelector(`time[datetime="${retryAt}"]`)).not.toBeNull();
	});

	it("gives each hosted session its own tool name, numbers repeat tools and shows the latest plan use once per computer", async () => {
		const resetAt = new Date(Date.now() + 4 * 86_400_000);
		const observedAt = Date.parse(nowIso);
		const weekly = {
			name: "Weekly",
			durationMinutes: 10_080,
			resetAt: +resetAt,
		};
		// Reports name sessions even when the running Attempt is not visible.
		const hostActivity = (...ids: number[]) => ({
			...busyReport.duty!.activity!,
			current: ids.slice(0, 1).map((id) => ({
				id: `8888888${id}-8888-4888-8888-888888888888`,
				title: `Task ${id}`,
				phase: "working" as const,
			})),
			currentCount: ids.length,
			hostedSessions: ids.map((id) => ({
				id: `8888888${id}-8888-4888-8888-888888888888`,
				attemptId: `6666666${id}-6666-4666-8666-666666666666`,
				provider: id === 2 ? "codex" : "claudeAgent",
				title: `Task ${id}`,
			})),
		});
		const threadHostReport: DispatcherHealthReport = {
			...busyReport,
			executor: "thread-host",
			lane: "thread-b",
			duty: {
				...busyReport.duty!,
				activity: hostActivity(1, 2),
				providers: [
					{
						id: "claudeAgent",
						name: "Claude",
						connected: true,
						planUsage: {
							source: "claude",
							observedAt,
							plan: "Max",
							windows: [
								{ ...weekly, usedPercent: 14 },
								{ ...weekly, name: "Weekly · Fable", usedPercent: 10 },
							],
						},
					},
				],
			},
		};
		const claudeReport: DispatcherHealthReport = {
			...busyReport,
			executor: "claude-code",
			lane: "lane-claude",
			duty: {
				...busyReport.duty!,
				planUsage: {
					"claude-code": {
						source: "claude",
						observedAt: observedAt - 1000,
						windows: [{ ...weekly, usedPercent: 10 }],
					},
				},
			},
		};
		const stoppedReport: DispatcherHealthReport = {
			...busyReport,
			executor: "devin",
			lane: "lane-devin",
			running: false,
			duty: {
				...busyReport.duty!,
				state: "stopped",
				activity: {
					...busyReport.duty!.activity!,
					current: [
						{ ...busyReport.duty!.activity!.current[0]!, phase: "starting" },
					],
					currentCount: 2,
				},
			},
		};

		api.listHealth.mockResolvedValue({
			reportedAt: nowIso,
			data: [
				claudeReport,
				threadHostReport,
				{
					...threadHostReport,
					lane: "thread-a",
					duty: { ...busyReport.duty!, activity: hostActivity(3) },
				},
				stoppedReport,
			],
		});
		// Only one of the three reported sessions has a visible running Attempt.
		const expiresAt = new Date(Date.now() + 600_000).toISOString();
		const session = (
			id: number,
			modelProvider: string,
			startedMinutesAgo: number,
			overrides: { executor?: string; machineName?: string } = {},
		) => ({
			attempt: {
				id: `6666666${id}-6666-4666-8666-666666666666`,
				executorType: "external_agent",
				executorId: "77777777-7777-4777-8777-777777777777",
				externalSessionKey: `thread-host:session-${id}`,
				runtimeState: "running",
				outcome: null,
				startedAt: new Date(
					Date.now() - startedMinutesAgo * 60_000,
				).toISOString(),
				heartbeatAt: nowIso,
				expiresAt,
				finishedAt: null,
				summary: null,
				metadata: {
					machineName: overrides.machineName ?? "Studio Mac",
					routing: {
						executor: overrides.executor ?? "thread-host",
						modelProvider,
					},
				},
			},
			workItem: {
				id: `8888888${id}-8888-4888-8888-888888888888`,
				title: `Task ${id}`,
			},
		});
		const running = [
			session(1, "claudeAgent", 30),
			session(4, "codex", 5, { machineName: "Other Mac" }),
			session(5, "openai", 5, { executor: "codex" }),
		];
		api.listAttempts.mockImplementation(
			async (input: { runtimeStates?: string[] }) => ({
				data: input?.runtimeStates ? running : [],
				nextCursor: null,
				hasMore: false,
			}),
		);

		const container = await renderPage();
		const quota = container.querySelector(
			'[aria-label="Plan use on Studio Mac"]',
		);
		expect(quota?.querySelectorAll("li")).toHaveLength(2);
		expect(quota?.textContent).toContain("Claude Code · Weekly");
		expect(quota?.textContent).toContain("86% left");
		expect(quota?.textContent).toContain("Claude Code · Weekly · Fable");
		expect(quota?.textContent).toContain("90% left");
		expect(quota?.textContent).toContain("Max plan");
		expect(quota?.textContent).toContain("resets in 4d");
		expect(
			quota?.querySelectorAll(`time[datetime="${resetAt.toISOString()}"]`),
		).toHaveLength(2);

		expect(
			container.querySelector("[data-computers-headline]")?.textContent,
		).toBe("1 computer · 4 agents working on 4 tasks");
		const names = [
			...container.querySelectorAll<HTMLElement>("[data-runner-row]"),
		].map((row) => [
			row.dataset.runnerRow,
			row.querySelector("[data-agent-name]")?.textContent,
		]);
		// Sessions sit where the agent host's busy row was; the standing
		// Claude Code agent keeps the plain name wherever it is listed.
		expect(names).toEqual([
			["lane-devin", "Devin"],
			["lane-claude", "Claude Code"],
			["session:66666661-6666-4666-8666-666666666666", `${HOST} · Claude Code`],
			["session:66666662-6666-4666-8666-666666666666", `${HOST} · Codex`],
			[
				"session:66666663-6666-4666-8666-666666666666",
				`${HOST} · Claude Code · session 2`,
			],
		]);
		const codex = container.querySelector(
			'[data-runner-row="session:66666662-6666-4666-8666-666666666666"]',
		);
		expect(codex?.textContent).toContain("Working");
		expect(codex?.textContent).toContain("Task 2");
		// The native integration supplies the host's name.
		expect(HOST).not.toBe("Thread host");
		expect(container.querySelector("table")?.textContent).not.toContain(
			"Thread host",
		);
		expect(container.querySelector("table")?.textContent).not.toContain(
			"Weekly",
		);

		const stopped = container.querySelector('[data-runner-row="lane-devin"]');
		expect(stopped?.textContent).toContain("Stopped");
		expect(stopped?.textContent).not.toContain("Starting");
		expect(stopped?.textContent).not.toContain("Deliver the Computers view");
		expect(stopped?.textContent).not.toContain("more running");
	});

	it("keeps host tasks that no running Attempt accounts for in the headline and card", async () => {
		const task = (id: number) => ({
			id: `9999999${id}-9999-4999-8999-999999999999`,
			title: `Hosted ${id}`,
			phase: "working" as const,
		});
		const host = (
			lane: string,
			listed: number[],
			currentCount: number,
		): DispatcherHealthReport => ({
			...busyReport,
			executor: "thread-host",
			lane,
			duty: {
				...busyReport.duty!,
				// The runner's integration names its host app at runtime.
				hostAppName: "Desk Host",
				activity: {
					...busyReport.duty!.activity!,
					current: listed.map(task),
					currentCount,
				},
			},
		});
		api.listHealth.mockResolvedValue({
			reportedAt: nowIso,
			data: [
				host("thread-a", [1, 2], 2),
				host("thread-b", [3, 4, 5], 6),
				host("thread-c", [6], 2),
			],
		});
		// Only one running Attempt is visible, for a task no host lists. Two
		// hosts have unlisted tasks, so either could be running it.
		api.listAttempts.mockImplementation(
			async (input: { runtimeStates?: string[] }) => ({
				data: input?.runtimeStates
					? [
							{
								attempt: {
									id: "66666667-6666-4666-8666-666666666666",
									executorType: "external_agent",
									executorId: "77777777-7777-4777-8777-777777777777",
									externalSessionKey: "thread-host:session-7",
									runtimeState: "running",
									outcome: null,
									startedAt: nowIso,
									heartbeatAt: nowIso,
									expiresAt: new Date(Date.now() + 600_000).toISOString(),
									finishedAt: null,
									summary: null,
									metadata: {
										machineName: "Studio Mac",
										routing: {
											executor: "thread-host",
											modelProvider: "codex",
										},
									},
								},
								workItem: { id: task(7).id, title: "Hosted 7" },
							},
						]
					: [],
				nextCursor: null,
				hasMore: false,
			}),
		);

		const container = await renderPage();
		expect(
			container.querySelector("[data-computers-headline]")?.textContent,
		).toBe("1 computer · 1 agent working · 10 active tasks");
		const names = Object.fromEntries(
			[...container.querySelectorAll<HTMLElement>("[data-runner-row]")].map(
				(row) => [
					row.dataset.runnerRow,
					row.querySelector("[data-agent-name]")?.textContent,
				],
			),
		);
		expect(names).toEqual({
			"session:66666667-6666-4666-8666-666666666666": "Desk Host · Codex",
			"thread-a": "Desk Host",
			"thread-b": "Desk Host · 2",
			"thread-c": "Desk Host · 3",
		});
		expect(
			container.querySelector('[data-runner-row="thread-a"]')?.textContent,
		).toContain("Tool not reported for these tasks");
		// The unlisted Attempt took one of thread-b's unlisted tasks.
		const remainder = container.querySelector('[data-runner-row="thread-b"]');
		expect(remainder?.textContent).toContain("Hosted 5");
		expect(remainder?.textContent).toContain("+2 more running");
	});
});
