import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import {
	dispatcherHealthQueryOptions,
	workRunnerAttemptsQueryOptions,
	workRunningAttemptsQueryOptions,
} from "@/lib/query-options/work-operations";
import * as runnerQuota from "@/lib/runner-quota";
import {
	type WorkAttemptProjection,
	groupRunnersByMachine,
} from "@/lib/work-runners";
import { ComputerCard } from "./computer-card";
import { attemptOutcomeBadge } from "./computers-badges";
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

it("fills the plan-use meter from the remaining percentage when used is missing", async () => {
	const now = Date.now();
	const report = computerReport(new Date(now).toISOString());
	const { active } = groupRunnersByMachine([report], now);
	const quotas = vi.spyOn(runnerQuota, "machineRunnerQuotas").mockReturnValue(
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
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		await act(async () =>
			root.render(
				<ComputerCard
					group={active[0]!}
					attempts={[]}
					running={[]}
					now={now}
					workTitles={new Map()}
					openRows={new Set()}
					onToggleRow={() => {}}
				/>,
			),
		);
		const meter = container.querySelector('[role="meter"]');
		expect(meter?.getAttribute("aria-valuenow")).toBe("80");
		expect(meter?.textContent).toContain("20% left");
	} finally {
		await act(async () => root.unmount());
		quotas.mockRestore();
	}
});

it("flags a computer after a policy change until its dispatcher reports the new revision", async () => {
	const now = new Date().toISOString();
	const report = computerReport(now);
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(workRunnerAttemptsQueryOptions().queryKey, emptyAttempts);
	client.setQueryData(
		workRunningAttemptsQueryOptions().queryKey,
		emptyAttempts,
	);
	const updateHealth = (
		appliedRoutingRevision: number,
		currentRoutingRevision: number,
	) =>
		client.setQueryData(dispatcherHealthQueryOptions().queryKey, {
			reportedAt: now,
			currentRoutingRevision,
			data: [
				{
					...report,
					duty: {
						id: "primary",
						kind: "service",
						state: "running",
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
	updateHealth(0, 0);

	const container = document.createElement("div");
	const root = createRoot(container);
	const machine = (id: string) =>
		container.querySelector(`[data-computer="${id}"]`)?.textContent;
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ComputersPage />
				</QueryClientProvider>,
			),
		);
		expect(machine("build-mac")).toContain("Routing revision 0");
		expect(machine("build-mac")).not.toContain("Routing out of date");

		await act(async () => {
			updateHealth(0, 1);
		});
		await vi.waitFor(() =>
			expect(machine("build-mac")).toContain(
				"Routing out of date · current revision 1",
			),
		);

		await act(async () => {
			updateHealth(1, 1);
		});
		await vi.waitFor(() =>
			expect(machine("build-mac")).toContain("Routing revision 1"),
		);
		expect(machine("build-mac")).not.toContain("Routing out of date");
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it.each(["running", "recent"] as const)(
	"shows Retry when the %s attempts fail and reloads both lists",
	async (failed) => {
		readRecent.mockReset().mockResolvedValue(emptyAttempts);
		readRunning.mockReset().mockResolvedValue(emptyAttempts);
		const failingRead = failed === "running" ? readRunning : readRecent;
		const retriedRead = Promise.withResolvers<typeof emptyAttempts>();
		failingRead
			.mockRejectedValueOnce(new Error("Read failed"))
			.mockReturnValueOnce(retriedRead.promise);

		const client = new QueryClient({
			defaultOptions: { queries: { enabled: false, retry: false } },
		});
		client.setQueryDefaults(workRunnerAttemptsQueryOptions().queryKey, {
			enabled: true,
		});
		client.setQueryDefaults(workRunningAttemptsQueryOptions().queryKey, {
			enabled: true,
		});
		const now = new Date().toISOString();
		client.setQueryData(dispatcherHealthQueryOptions().queryKey, {
			reportedAt: now,
			data: [computerReport(now)],
		});
		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<ComputersPage />
					</QueryClientProvider>,
				),
			);
			await vi.waitFor(() =>
				expect(container.textContent).toContain(
					"Could not load agent activity",
				),
			);
			expect(container.textContent).not.toContain("no agents working");
			const retry = [...container.querySelectorAll("button")].find(
				(button) => button.textContent === "Retry",
			);
			expect(retry).toBeDefined();
			await act(async () => retry?.click());
			expect(container.textContent).not.toContain("no agents working");
			await act(async () => retriedRead.resolve(emptyAttempts));
			await vi.waitFor(() =>
				expect(container.textContent).toContain("no agents working right now"),
			);
			expect(readRecent).toHaveBeenCalledTimes(2);
			expect(readRunning).toHaveBeenCalledTimes(2);
			expect(container.textContent).not.toContain(
				"Could not load agent activity",
			);
		} finally {
			await act(async () => root.unmount());
			client.clear();
		}
	},
);

it("shows the Linked Macs load error and tries the request again on click", async () => {
	const fetchDevices = vi
		.fn()
		.mockRejectedValueOnce(new Error("Device list request failed"))
		.mockResolvedValueOnce(Response.json({ json: { devices: [] } }));
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	client.setQueryDefaults(
		osQuery.machines.listDevices.queryOptions().queryKey,
		{
			enabled: true,
		},
	);
	const now = new Date().toISOString();
	client.setQueryData(dispatcherHealthQueryOptions().queryKey, {
		reportedAt: now,
		data: [computerReport(now)],
	});
	client.setQueryData(workRunnerAttemptsQueryOptions().queryKey, emptyAttempts);
	client.setQueryData(
		workRunningAttemptsQueryOptions().queryKey,
		emptyAttempts,
	);

	const container = document.createElement("div");
	const root = createRoot(container);
	vi.stubGlobal("fetch", fetchDevices);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ComputersPage />
				</QueryClientProvider>,
			),
		);
		const linkedMacs = () =>
			container.querySelector(
				'section[aria-labelledby="linked-macs-headline"]',
			);
		await vi.waitFor(() =>
			expect(linkedMacs()?.textContent).toContain(
				"Linked Macs could not be loaded",
			),
		);
		const retry = [...linkedMacs()!.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		expect(retry).toBeDefined();
		await act(async () => retry?.click());
		await vi.waitFor(() => expect(linkedMacs()).toBeNull());
		expect(fetchDevices).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});

it.each(["health", "recent", "running"] as const)(
	"keeps computer cards visible when the 30-second %s refresh fails",
	async (failed) => {
		vi.useFakeTimers();
		const now = new Date().toISOString();
		const healthReport = { reportedAt: now, data: [computerReport(now)] };
		readHealth.mockReset().mockResolvedValue(healthReport);
		readRecent.mockReset().mockResolvedValue(emptyAttempts);
		readRunning.mockReset().mockResolvedValue(emptyAttempts);
		const reads = {
			health: readHealth,
			recent: readRecent,
			running: readRunning,
		};

		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		const root = createRoot(container);
		const card = () => container.querySelector('[data-computer="build-mac"]');
		const notice = () =>
			container.querySelector('[data-slot="alert"][role="status"]');
		const noticeText =
			"Could not refresh computers. Showing the last loaded data.";
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<ComputersPage />
					</QueryClientProvider>,
				),
			);
			await act(() => vi.advanceTimersByTimeAsync(1));
			const loadedCard = card();
			expect(loadedCard?.textContent).toContain("Build Mac");
			expect(container.textContent).not.toContain(noticeText);

			reads[failed].mockRejectedValueOnce(new Error("Refresh failed"));
			await act(() => vi.advanceTimersByTimeAsync(30_000));
			expect(card()).toBe(loadedCard);
			expect(notice()?.textContent).toContain(noticeText);

			const retry = notice()?.querySelector("button");
			expect(retry?.textContent).toBe("Try again");
			await act(async () => retry?.click());
			await act(() => vi.advanceTimersByTimeAsync(1));
			expect(reads[failed]).toHaveBeenCalledTimes(3);
			expect(container.textContent).not.toContain(noticeText);
			expect(card()).toBe(loadedCard);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			vi.useRealTimers();
		}
	},
);

it("shows plain-word labels for run states, including unmapped ones", () => {
	const badge = (runtimeState: string) =>
		attemptOutcomeBadge({
			outcome: null,
			runtimeState,
		} as WorkAttemptProjection["attempt"]).label;
	expect(badge("queued")).toBe("Queued");
	expect(badge("retrying")).toBe("Retrying");
	expect(badge("timed_out")).toBe("Timed out");
	expect(badge("paused")).toBe("Paused");
});
