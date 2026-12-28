import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import * as runnerQuota from "@/lib/runner-quota";
import { ComputersPage } from "./computers-page";

const { readHealth, readRecent, readRunning } = vi.hoisted(() => ({
	readHealth: vi.fn(),
	readRecent: vi.fn(),
	readRunning: vi.fn(),
}));

vi.mock("@/lib/query-options/work-operations", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@/lib/query-options/work-operations")
		>();
	return {
		...actual,
		dispatcherHealthQueryOptions: () => ({
			...actual.dispatcherHealthQueryOptions(),
			queryFn: readHealth,
		}),
		workRunnerAttemptsQueryOptions: () => ({
			...actual.workRunnerAttemptsQueryOptions(),
			queryFn: readRecent,
		}),
		workRunningAttemptsQueryOptions: () => ({
			...actual.workRunningAttemptsQueryOptions(),
			queryFn: readRunning,
		}),
	};
});

function computerReport(now: string): DispatcherHealthReport {
	return {
		reporterId: "build-mac",
		machineName: "Build Mac",
		executor: "codex",
		lane: "primary",
		running: true,
		observedAt: now,
		reportedAt: now,
		lastAdmissionAt: null,
		topReason: null,
		ageSeconds: 0,
		staleAfterSeconds: 300,
		stale: false,
	};
}

const emptyAttempts = { data: [], nextCursor: null, hasMore: false };

beforeEach(() => {
	const now = new Date().toISOString();
	readHealth.mockReset().mockResolvedValue({
		reportedAt: now,
		data: [computerReport(now)],
	});
	readRecent.mockReset().mockResolvedValue(emptyAttempts);
	readRunning.mockReset().mockResolvedValue(emptyAttempts);
});

async function renderComputers({ loadLinkedMacs = false } = {}) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryDefaults(
		osQuery.machines.listDevices.queryOptions().queryKey,
		{
			enabled: loadLinkedMacs,
		},
	);
	const container = document.createElement("div");
	const root = createRoot(container);
	onTestFinished(async () => {
		await act(async () => root.unmount());
		client.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<ComputersPage />
			</QueryClientProvider>,
		),
	);
	return { client, container };
}

async function clickButton(scope: ParentNode, label: string) {
	const button = [...scope.querySelectorAll("button")].find(
		(candidate) => candidate.textContent === label,
	);
	expect(button?.disabled).toBe(false);
	await act(async () => button!.click());
}

it("shows one row per machine with its latest report, CLI version and write status", async () => {
	const now = new Date().toISOString();
	const earlier = new Date(Date.parse(now) - 3_600_000).toISOString();
	const report = computerReport(now);
	readHealth.mockResolvedValue({
		reportedAt: now,
		data: [
			{
				...report,
				lane: "old",
				reportedAt: earlier,
				observedAt: earlier,
				stale: true,
				cliVersion: "1.0.0",
				machineWriteEnabled: true,
			},
			{
				...report,
				observedAt: earlier,
				cliVersion: "2.0.0",
				machineWriteEnabled: false,
			},
			{
				...report,
				reporterId: "other-mac",
				machineName: "Other Mac",
				reportedAt: earlier,
				observedAt: earlier,
				stale: true,
				cliVersion: "3.0.0",
				machineWriteEnabled: true,
			},
			{
				...report,
				reporterId: "older-cli",
				machineName: "Older CLI",
			},
		],
	});

	const { container } = await renderComputers();
	await vi.waitFor(() => {
		const rows = container.querySelectorAll<HTMLTableRowElement>(
			'table[aria-label="Machines"] tbody tr',
		);
		expect(rows).toHaveLength(3);
		expect(rows[0]?.cells[1]?.textContent).toContain("2.0.0");
		expect(rows[0]?.querySelector("time")?.dateTime).toBe(now);
		expect(rows[0]?.cells[3]?.textContent).toContain("Off");
		expect(rows[1]?.querySelector("time")?.dateTime).toBe(earlier);
		expect(rows[1]?.cells[3]?.textContent).toContain("On");
		expect(rows[2]?.cells[3]?.textContent).toContain("Not reported");
	});
});

it("presents used and remaining quota when only the remaining percentage is known", async () => {
	vi.spyOn(runnerQuota, "machineRunnerQuotas").mockReturnValue(
		new Map([
			[
				"codex",
				{
					planType: null,
					windows: [
						{
							name: "Weekly",
							usedPercent: null,
							remainingPercent: 20,
							resetAt: null,
						},
					],
				},
			],
		]),
	);

	const { container } = await renderComputers();
	await vi.waitFor(() => {
		const meter = container.querySelector('[role="meter"]');
		expect(meter?.getAttribute("aria-valuenow")).toBe("80");
		expect(meter?.textContent).toContain("20% left");
	});
});

it("flags a computer after a policy change until its dispatcher reports the new revision", async () => {
	const now = new Date().toISOString();
	const report = computerReport(now);
	const health = (
		appliedRoutingRevision: number,
		currentRoutingRevision: number,
	) => ({
		reportedAt: now,
		currentRoutingRevision,
		data: [
			{
				...report,
				duty: {
					id: "primary",
					kind: "service" as const,
					state: "running" as const,
					observedAt: now,
					lastRunAt: null,
					lastExitAt: null,
					lastExitCode: null,
					lastExecutor: null,
					restartsLastHour: 0,
					retryAt: null,
					lastProblem: null,
					appliedRoutingRevision,
				},
			},
		],
	});
	readHealth.mockResolvedValue(health(0, 0));
	const { client, container } = await renderComputers();
	const card = () => container.querySelector('[data-computer="build-mac"]');
	const updateHealth = async (applied: number, current: number) =>
		act(async () => {
			client.setQueryData(
				dispatcherHealthQueryOptions().queryKey,
				health(applied, current),
			);
		});

	await vi.waitFor(() =>
		expect(card()?.textContent).toContain("Routing rules version 0"),
	);
	await updateHealth(0, 1);
	await vi.waitFor(() =>
		expect(card()?.textContent).toContain(
			"Routing rules out of date · current version 1",
		),
	);
	await updateHealth(1, 1);
	await vi.waitFor(() => {
		expect(card()?.textContent).toContain("Routing rules version 1");
		expect(card()?.textContent).not.toContain("Routing out of date");
	});
});

const attemptReads = [
	["recent", readRecent],
	["running", readRunning],
] as const;

it.each(attemptReads)(
	"keeps a failed %s activity read distinct from an empty list until Retry succeeds",
	async (_name, read) => {
		const retriedRead = Promise.withResolvers<typeof emptyAttempts>();
		read
			.mockRejectedValueOnce(new Error("Read failed"))
			.mockReturnValueOnce(retriedRead.promise);

		const { container } = await renderComputers();
		const alert = () => container.querySelector('[role="alert"]');
		const emptyMessage = "no agents working right now";
		await vi.waitFor(() =>
			expect(alert()?.textContent).toContain("Could not load agent activity"),
		);
		expect(container.textContent).not.toContain(emptyMessage);

		await clickButton(alert()!, "Try again");
		await vi.waitFor(() =>
			expect(
				container.querySelector(
					'[role="status"][aria-label="Loading agent activity"]',
				),
			).not.toBeNull(),
		);
		expect(container.textContent).not.toContain(emptyMessage);
		await act(async () => retriedRead.resolve(emptyAttempts));
		await vi.waitFor(() =>
			expect(container.textContent).toContain(emptyMessage),
		);
	},
);

it("shows the Linked Macs load error and hides the section when Retry finds no devices", async () => {
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockRejectedValueOnce(new Error("Device list request failed"))
			.mockResolvedValueOnce(Response.json({ json: { devices: [] } })),
	);
	const { container } = await renderComputers({ loadLinkedMacs: true });
	const linkedMacs = () =>
		container.querySelector('section[aria-labelledby="linked-macs-headline"]');

	await vi.waitFor(() =>
		expect(
			linkedMacs()?.querySelector('[role="alert"]')?.textContent,
		).toContain("Linked Macs could not be loaded"),
	);
	await clickButton(linkedMacs()!, "Try again");
	await vi.waitFor(() => expect(linkedMacs()).toBeNull());
});

it.each([["health", readHealth], ...attemptReads] as const)(
	"keeps the computer visible when the %s refresh fails and clears the warning on retry",
	async (_name, read) => {
		vi.useFakeTimers();
		const { container } = await renderComputers();
		const card = () => container.querySelector('[data-computer="build-mac"]');
		const noticeText =
			"Could not refresh computers. Showing the last loaded data.";
		await act(() => vi.advanceTimersByTimeAsync(1));

		read.mockRejectedValueOnce(new Error("Refresh failed"));
		await act(() => vi.advanceTimersByTimeAsync(30_000));
		const notice = [...container.querySelectorAll('[role="status"]')].find(
			(status) => status.textContent?.includes(noticeText),
		);
		expect(card()?.textContent).toContain("Build Mac");
		expect(notice).toBeDefined();

		await clickButton(notice!, "Try again");
		await act(() => vi.advanceTimersByTimeAsync(1));
		expect(container.textContent).not.toContain(noticeText);
		expect(card()?.textContent).toContain("Build Mac");
	},
);
