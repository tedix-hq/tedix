import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { osQuery } from "@/lib/os-query-options";
import { TooltipProvider } from "./kumo/tooltip";
import { HostAgentApp } from "./host-agent-app";
import { RunActivity, RunStatusBadge } from "./host-agent-sections";

const healthRead = vi.hoisted(() => ({
	queryFn: undefined as undefined | (() => Promise<unknown>),
}));

vi.mock("@/lib/query-options/work-operations", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@/lib/query-options/work-operations")
		>();
	return {
		...actual,
		dispatcherHealthQueryOptions: () => {
			const options = actual.dispatcherHealthQueryOptions();
			return healthRead.queryFn
				? { ...options, queryFn: healthRead.queryFn }
				: options;
		},
	};
});

vi.mock("@/lib/api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/api")>()),
	osSupervisorStream: async function* () {
		yield "heartbeat";
	},
}));

it("distinguishes a pending step read, a failed read, and a run with no steps", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	const workItemId = "work";
	const stepQuery = (attemptId: string) =>
		osQuery.workItems.listAttemptSteps.queryOptions({
			input: { id: workItemId, attemptId, mode: "snapshot", limit: 1 },
		});
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		client.setQueryData(stepQuery("empty").queryKey, {
			attemptId: "empty",
			live: true,
			steps: [],
			messages: [],
		});
		await expect(
			client.fetchQuery({
				queryKey: stepQuery("failed").queryKey,
				queryFn: () => Promise.reject(new Error("Step read failed")),
			}),
		).rejects.toThrow("Step read failed");

		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<RunActivity workItemId={workItemId} attemptId="pending" />
					<div>
						<RunStatusBadge workItemId={workItemId} attemptId="failed" />
						<RunActivity workItemId={workItemId} attemptId="failed" />
					</div>
					<div>
						<RunActivity workItemId={workItemId} attemptId="empty" />
					</div>
				</QueryClientProvider>,
			),
		);
		const [pending, failed, empty] = container.children;
		expect(pending?.matches('[data-slot="skeleton"]')).toBe(true);
		expect(failed?.querySelector('[data-slot="badge"]')?.textContent).toBe(
			"Unknown",
		);
		expect(failed?.querySelector('[data-slot="text"]')?.textContent).toBe(
			"Activity unavailable",
		);
		expect(empty?.textContent).toBe("—");
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it("offers setup links once the machine reports have loaded empty", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(dispatcherHealthQueryOptions().queryKey, {
		reportedAt: new Date().toISOString(),
		data: [],
	});
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<HostAgentApp dailyGoal={7} />
				</QueryClientProvider>,
			),
		);
		const empty = container.querySelectorAll('[data-slot="empty"]');
		expect(empty).toHaveLength(1);
		expect(empty[0]?.querySelector("h2")?.textContent).toBe(
			"Connect a machine",
		);
		expect(
			Array.from(empty[0]!.querySelectorAll("a"), (link) => link.href),
		).toEqual([
			"https://docs.tedix.dev/download#desktop-for-macos",
			"https://docs.tedix.dev/cli#set-up-codex-and-claude-code",
		]);
		expect(container.textContent).not.toMatch(
			/No machines reporting|No providers reporting|No runner throughput reported/,
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it("keeps a machine visible as its latest report ages from online to offline", async () => {
	vi.useFakeTimers();
	const reportedAt = "2026-07-14T10:00:00.000Z";
	vi.setSystemTime(new Date(reportedAt));
	const report: DispatcherHealthReport = {
		reporterId: "mac",
		executor: "codex",
		lane: "primary",
		machineName: "Build Mac",
		reportedAt,
		observedAt: reportedAt,
		running: true,
		lastAdmissionAt: null,
		topReason: null,
		ageSeconds: 0,
		staleAfterSeconds: 300,
		stale: false,
	};
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(dispatcherHealthQueryOptions().queryKey, {
		reportedAt,
		data: [
			{
				...report,
				lane: "old",
				reportedAt: "2026-07-14T09:00:00.000Z",
				ageSeconds: 3600,
				stale: true,
			},
			report,
		],
	});
	const container = document.createElement("div");
	const root = createRoot(container);
	const table = () => container.querySelector('table[aria-label="Machines"]');
	const firstCell = () => table()?.querySelector("tbody tr td");
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<HostAgentApp dailyGoal={7} />
					</TooltipProvider>
				</QueryClientProvider>,
			),
		);
		expect(table()?.querySelector("th")?.textContent).toBe("Status");
		expect(firstCell()?.textContent).toContain("Online");
		expect(firstCell()?.nextElementSibling?.textContent).toContain("Build Mac");
		expect(table()?.textContent).toContain("No current report on new runs");
		expect(container.textContent).not.toMatch(/unknown|admission/i);

		await act(async () => vi.advanceTimersByTimeAsync(120_000));
		expect(firstCell()?.textContent).toContain("Stale");

		await act(async () => vi.advanceTimersByTimeAsync(185_000));
		expect(firstCell()?.textContent).toContain("Offline");
		expect(table()?.querySelectorAll("tbody tr")).toHaveLength(1);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.useRealTimers();
	}
});

it("folds a full run before filtering or paginating recent events", async () => {
	vi.useFakeTimers();
	const now = new Date(2026, 6, 14, 12);
	vi.setSystemTime(now);
	const day = new Date(now);
	day.setHours(0, 0, 0, 0);
	const at = (minutesAgo: number) =>
		new Date(now.getTime() - minutesAgo * 60_000).toISOString();
	const firstWork = "00000000-0000-4000-8000-000000000001";
	const secondWork = "00000000-0000-4000-8000-000000000002";
	const routingEvent = {
		workItemId: firstWork,
		title: "Review queue",
		decisionModel: "clef",
		executor: "codex",
		likelihood: null,
	};
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(
		osQuery.dispatcherHealth.getSupervisorActivity.queryOptions({
			input: { since: day.toISOString() },
		}).queryKey,
		{
			total: 1,
			recent: [{ id: secondWork, title: "Review queue", liveAt: at(42) }],
			routing: [
				...Array.from({ length: 41 }, (_, index) => ({
					...routingEvent,
					id: `route-${index}`,
					at: at(index + 1),
					workItemId: index === 1 ? secondWork : firstWork,
				})),
				{ ...routingEvent, id: "older-route", at: at(43) },
			],
		},
	);
	const container = document.createElement("div");
	const root = createRoot(container);
	const eventRows = () =>
		Array.from(
			container.querySelectorAll<HTMLTableRowElement>(
				'table[aria-label="Recent events"] tbody tr',
			),
		);
	const eventLabels = () =>
		eventRows().map((row) => row.cells[1]?.lastElementChild?.textContent);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<HostAgentApp dailyGoal={7} />
					</TooltipProvider>
				</QueryClientProvider>,
			),
		);
		expect(eventLabels()).toEqual([
			"Tedix chose codex ×41",
			"Went live",
			"Tedix chose codex",
		]);
		const [groupedRow] = eventRows();
		if (!groupedRow) throw new Error("Missing grouped recent-events row");
		expect(
			Array.from(groupedRow.querySelectorAll("time"), (time) => time.dateTime),
		).toEqual([at(41), at(1)]);
		expect(
			Array.from(groupedRow.querySelectorAll("a"), (link) =>
				link.getAttribute("href"),
			),
		).toEqual([`/work/items/${firstWork}`, `/work/items/${secondWork}`]);
		const filter = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Tedix chose codex",
		);
		expect(filter).toBeDefined();
		await act(async () => filter?.click());
		expect(eventLabels()).toEqual([
			"Tedix chose codex ×41",
			"Tedix chose codex",
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.useRealTimers();
	}
});

it("retries only the failed machine read and clears the notice on success", async () => {
	const healthOptions = dispatcherHealthQueryOptions();
	const report = { reportedAt: new Date().toISOString(), data: [] };
	const queryFn = vi
		.fn()
		.mockRejectedValueOnce(new Error("Health unavailable"))
		.mockResolvedValue(report);
	healthRead.queryFn = queryFn;
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		await expect(
			client.fetchQuery({ queryKey: healthOptions.queryKey, queryFn }),
		).rejects.toThrow("Health unavailable");
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<HostAgentApp dailyGoal={7} />
				</QueryClientProvider>,
			),
		);
		expect(container.textContent).toContain("Some data could not be refreshed");
		expect(container.querySelector('[data-slot="empty"]')).toBeNull();
		const retry = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Retry",
		);
		expect(retry).toBeDefined();
		await act(async () => {
			retry?.click();
			await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
		});
		expect(queryFn).toHaveBeenCalledTimes(2);
		await vi.waitFor(() =>
			expect(container.textContent).not.toContain(
				"Some data could not be refreshed",
			),
		);
		expect(container.querySelector('[data-slot="empty"]')).not.toBeNull();
	} finally {
		healthRead.queryFn = undefined;
		await act(async () => root.unmount());
		client.clear();
	}
});
