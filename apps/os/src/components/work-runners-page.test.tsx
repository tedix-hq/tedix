// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WorkRunnersPage } from "./work-runners-page";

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
				<WorkRunnersPage />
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
					title: "Deliver Runners view",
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

describe("WorkRunnersPage", () => {
	it("shows grouped problems on top, renders busy and idle rows without fillers, and opens runner details", async () => {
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

		expect(text).toContain("Answer 2 open questions");
		expect(text).toContain("Waiting for verified parity");
		expect(text).toContain("OpenCode");
		expect(text).toContain("Deliver Runners view");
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
		expect(detail?.textContent).toContain("Coordinator hold");
		expect(detail?.textContent).toContain("Waiting for verified parity");
		expect(detail?.textContent).toContain("Totals (3):");
		expect(detail?.textContent).toContain(
			"Sample: showing 1 of 3 skipped tasks",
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
		expect(row?.textContent).toContain("28 skipped");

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
		expect(text).toContain("23 no coordinator");
		expect(text).toContain("5 other");
		expect(text).toContain("Sample: showing 2 of 28 skipped tasks");
		expect(text).toContain("Retry in 2h");
		expect(text).toContain("Recheck time not reported by runner");
		expect(text).not.toContain("<time>");
		expect(detail?.querySelector(`time[datetime="${retryAt}"]`)).not.toBeNull();
	});

	it("surfaces 5-hour and Weekly subscription headroom and reset times in rows and expanded details", async () => {
		const reset5h = new Date(Date.now() + 3 * 3_600_000).toISOString();
		const resetWeekly = new Date(Date.now() + 4 * 86_400_000).toISOString();
		const codexReport = {
			...busyReport,
			executor: "codex",
			lane: "lane-codex",
			quota: {
				planType: "pro",
				windows: [
					{ name: "5-hour", usedPercent: 22, resetsAt: reset5h },
					{ name: "Weekly", usedPercent: 86, resetsAt: resetWeekly },
				],
			},
		} as unknown as DispatcherHealthReport;

		api.listHealth.mockResolvedValue({
			reportedAt: nowIso,
			data: [codexReport],
		});
		api.listAttempts.mockResolvedValue({
			data: [],
			nextCursor: null,
			hasMore: false,
		});

		const container = await renderPage();
		const row = container.querySelector('[data-runner-row="lane-codex"]');
		expect(row?.textContent).toContain("Pro plan");
		expect(row?.textContent).toContain("5-hour: 78% left");
		expect(row?.textContent).toContain("resets in 3h");
		expect(row?.textContent).toContain("Weekly: 14% left");
		expect(row?.textContent).toContain("resets in 4d");

		const toggle = container.querySelector<HTMLButtonElement>(
			'button[aria-label="Show details for Codex"]',
		);
		await act(async () => {
			toggle!.click();
		});

		const detail = container.querySelector(
			'[data-runner-details="lane-codex"]',
		);
		expect(detail?.textContent).toContain("Subscription headroom");
		expect(detail?.textContent).toContain("22% used");
		expect(detail?.textContent).toContain("86% used");
		expect(detail?.querySelectorAll('[role="meter"]')).toHaveLength(2);
		expect(detail?.querySelector(`time[datetime="${reset5h}"]`)).not.toBeNull();
		expect(
			detail?.querySelector(`time[datetime="${resetWeekly}"]`),
		).not.toBeNull();
	});
});
