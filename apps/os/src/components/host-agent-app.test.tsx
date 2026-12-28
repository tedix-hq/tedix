import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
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

let client: QueryClient;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	container = document.createElement("div");
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	healthRead.queryFn = undefined;
	vi.useRealTimers();
});

function render(content: ReactNode = <HostAgentApp dailyGoal={7} />) {
	return act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<TooltipProvider>{content}</TooltipProvider>
			</QueryClientProvider>,
		);
	});
}

it("distinguishes a pending step read, a failed read, and a run with no steps", async () => {
	const workItemId = "work";
	const stepQuery = (attemptId: string) =>
		osQuery.workItems.listAttemptSteps.queryOptions({
			input: { id: workItemId, attemptId, mode: "snapshot", limit: 1 },
		});
	client.setQueryData(stepQuery("empty").queryKey, {
		attemptId: "empty",
		live: true,
		steps: [],
		messages: [],
	});
	await client.prefetchQuery({
		queryKey: stepQuery("failed").queryKey,
		queryFn: () => Promise.reject(new Error("Step read failed")),
	});

	await render(
		<>
			<RunActivity workItemId={workItemId} attemptId="pending" />
			<div>
				<RunStatusBadge workItemId={workItemId} attemptId="failed" />
				<RunActivity workItemId={workItemId} attemptId="failed" />
			</div>
			<div>
				<RunActivity workItemId={workItemId} attemptId="empty" />
			</div>
		</>,
	);
	const [pending, failed, empty] = container.children;
	expect(pending?.matches('[data-slot="skeleton"]')).toBe(true);
	expect(failed?.textContent).toContain("Unknown");
	expect(failed?.textContent).toContain("Activity unavailable");
	expect(empty?.textContent).toBe("—");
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
	const table = () => container.querySelector('table[aria-label="Machines"]');
	const firstCell = () => table()?.querySelector("tbody tr td");
	await render();
	expect(table()?.querySelector("th")?.textContent).toBe("Status");
	expect(firstCell()?.textContent).toContain("Online");
	expect(table()?.textContent).toContain("No current report on new runs");

	await act(async () => vi.advanceTimersByTimeAsync(120_000));
	expect(firstCell()?.textContent).toContain("Stale");

	await act(async () => vi.advanceTimersByTimeAsync(185_000));
	expect(firstCell()?.textContent).toContain("Offline");
	expect(firstCell()?.closest("tr")?.textContent).toContain("Build Mac");
	expect(table()?.querySelectorAll("tbody tr")).toHaveLength(1);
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
	const eventRows = () =>
		container.querySelectorAll<HTMLTableRowElement>(
			'table[aria-label="Recent events"] tbody tr',
		);
	const eventLabels = () =>
		Array.from(
			eventRows(),
			(row) => row.cells[1]?.lastElementChild?.textContent,
		);

	await render();
	expect(eventLabels()).toEqual([
		"Tedix chose codex ×41",
		"Change released",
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
	await act(async () => filter?.click());
	expect(filter?.getAttribute("aria-pressed")).toBe("true");
	expect(eventLabels()).toEqual(["Tedix chose codex ×41", "Tedix chose codex"]);
});

it("replaces the machine read error with setup links after a successful retry", async () => {
	await client.prefetchQuery({
		queryKey: dispatcherHealthQueryOptions().queryKey,
		queryFn: () => Promise.reject(new Error("Health unavailable")),
	});
	healthRead.queryFn = async () => ({
		reportedAt: new Date().toISOString(),
		data: [],
	});
	const alert = () => container.querySelector('[role="alert"]');
	const setup = () =>
		Array.from(container.querySelectorAll("h2")).find(
			(heading) => heading.textContent === "Connect a machine",
		);

	await render();
	expect(alert()?.textContent).toContain("Some data could not be refreshed");
	expect(setup()).toBeUndefined();
	const retry = Array.from(alert()?.querySelectorAll("button") ?? []).find(
		(button) => button.textContent === "Try again",
	);
	await act(async () => retry?.click());
	await vi.waitFor(() => expect(setup()).toBeDefined());
	expect(alert()).toBeNull();
	expect(
		Array.from(container.querySelectorAll("a"), (link) => link.href),
	).toEqual(
		expect.arrayContaining([
			"https://docs.tedix.dev/download#desktop-for-macos",
			"https://docs.tedix.dev/cli#set-up-codex-and-claude-code",
		]),
	);
});
