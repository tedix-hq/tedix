import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import type { Machine } from "@tedix/api-contract/schemas/machines";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	listMachines: vi.fn(),
	listToolCalls: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		machines: {
			list: mocks.listMachines,
			listToolCalls: mocks.listToolCalls,
		},
	},
}));

vi.mock("./work-operations-shared", () => ({
	namedWorkPrincipal: (_type: string, id: string) => id,
	useWorkPrincipalNames: () => new Map<string, string>(),
}));

import {
	OrganizationMachines,
	summarizeMachineActivity,
} from "./organization-machines";

const NOW_ISO = "2026-11-28T16:35:14.351Z";
const NOW_MS = Date.parse(NOW_ISO);
const STALE_OBSERVED_AT = "2026-11-27T17:07:40.113Z";
const FRESH_OBSERVED_AT = "2026-11-28T16:34:50.000Z";

const STALE_WORK_1 = "cd5cd33d-70fa-42e8-9c57-deb3b1458e6f";
const STALE_WORK_2 = "b1c86f3a-f4de-41e3-9e58-5bfea649765b";
const FRESH_WORK_1 = "11111111-1111-4111-8111-111111111111";

function makeReport(
	overrides: Partial<DispatcherHealthReport> & {
		reporterId: string;
		executor: string;
		lane: string;
	},
): DispatcherHealthReport {
	return {
		running: true,
		observedAt: FRESH_OBSERVED_AT,
		reportedAt: FRESH_OBSERVED_AT,
		lastAdmissionAt: null,
		topReason: null,
		duty: null,
		machineName: "studio-mac",
		cliVersion: "0.38.3",
		ageSeconds: 24,
		staleAfterSeconds: 300,
		stale: false,
		...overrides,
	};
}

function makeActivityDuty(input: {
	id: string;
	observedAt: string;
	executor: string;
	currentCount: number;
	current?: Array<{
		id: string;
		title?: string;
		phase: "starting" | "working" | "finishing";
	}>;
}) {
	return {
		id: input.id,
		kind: "service" as const,
		state: "running" as const,
		observedAt: input.observedAt,
		lastRunAt: input.observedAt,
		lastExitAt: null,
		lastExitCode: null,
		lastExecutor: input.executor,
		restartsLastHour: 0,
		retryAt: null,
		lastProblem: null,
		activity: {
			current: input.current ?? [],
			currentCount: input.currentCount,
			waiting: [],
			nextCheckAt: null,
			lastCompleted: null,
		},
	};
}

beforeEach(() => {
	mocks.listMachines.mockReset();
	mocks.listToolCalls.mockReset();
	mocks.listToolCalls.mockResolvedValue({
		from: STALE_OBSERVED_AT,
		until: NOW_ISO,
		calls: [],
		nextCursor: null,
	});
});

describe("OrganizationMachines freshness and reporter separation", () => {
	it("excludes stale reporter observations from live runs, distinguishes historical counts, and keeps reporter IDs distinct on coinciding lanes", async () => {
		const machines: Machine[] = [
			{
				machineName: "Aarons-MacBook-Pro-2",
				executors: ["codex", "devin", "opencode"],
				lastSeenAt: "2026-11-27T17:07:51.379Z",
				cliVersion: "0.37.27",
				machineTools: ["read_file"],
				online: false,
			},
			{
				machineName: "Aaron's MacBook",
				executors: ["codex"],
				lastSeenAt: FRESH_OBSERVED_AT,
				cliVersion: "0.38.3",
				machineTools: ["read_file", "edit_file", "run_command"],
				online: true,
			},
		];
		mocks.listMachines.mockResolvedValue({ machines });

		const sharedLane = "be769013d00e34cd";
		const reports: DispatcherHealthReport[] = [
			// Stale reporter on offline machine (expired observedAt even if stale flag were false)
			makeReport({
				reporterId: "6f010d0d6633cd451158bafcce0303e2",
				machineName: "Aarons-MacBook-Pro-2",
				executor: "codex",
				lane: sharedLane,
				observedAt: STALE_OBSERVED_AT,
				reportedAt: STALE_OBSERVED_AT,
				ageSeconds: 84_454,
				stale: true,
				duty: makeActivityDuty({
					id: "codex",
					observedAt: STALE_OBSERVED_AT,
					executor: "codex",
					currentCount: 3,
				}),
			}),
			makeReport({
				reporterId: "6f010d0d6633cd451158bafcce0303e2",
				machineName: "Aarons-MacBook-Pro-2",
				executor: "devin",
				lane: "57db212ffdeabaa8",
				observedAt: STALE_OBSERVED_AT,
				reportedAt: STALE_OBSERVED_AT,
				ageSeconds: 84_454,
				stale: true,
				duty: makeActivityDuty({
					id: "devin",
					observedAt: STALE_OBSERVED_AT,
					executor: "devin",
					currentCount: 2,
				}),
			}),
			makeReport({
				reporterId: "6f010d0d6633cd451158bafcce0303e2",
				machineName: "Aarons-MacBook-Pro-2",
				executor: "opencode",
				lane: "opencode-lane",
				observedAt: STALE_OBSERVED_AT,
				reportedAt: STALE_OBSERVED_AT,
				ageSeconds: 84_454,
				stale: false,
				duty: makeActivityDuty({
					id: "opencode",
					observedAt: STALE_OBSERVED_AT,
					executor: "opencode",
					currentCount: 10,
					current: [
						{ id: STALE_WORK_1, title: "Stale task one", phase: "working" },
						{ id: STALE_WORK_2, title: "Stale task two", phase: "working" },
					],
				}),
			}),
			// Fresh reporter on online machine sharing the same lane ID as a stale reporter on the same machineName
			makeReport({
				reporterId: "3bf518a7ddaae74ef7a522330dc18a96",
				machineName: "Aaron's MacBook",
				executor: "codex",
				lane: sharedLane,
				observedAt: FRESH_OBSERVED_AT,
				reportedAt: FRESH_OBSERVED_AT,
				ageSeconds: 24,
				stale: false,
				duty: makeActivityDuty({
					id: "codex",
					observedAt: FRESH_OBSERVED_AT,
					executor: "codex",
					currentCount: 2,
					current: [
						{ id: FRESH_WORK_1, title: "Fresh active task", phase: "working" },
					],
				}),
			}),
			makeReport({
				reporterId: "6f010d0d6633cd451158bafcce0303e2",
				machineName: "Aaron's MacBook",
				executor: "codex",
				lane: sharedLane,
				observedAt: STALE_OBSERVED_AT,
				reportedAt: STALE_OBSERVED_AT,
				ageSeconds: 84_454,
				stale: true,
				duty: makeActivityDuty({
					id: "codex",
					observedAt: STALE_OBSERVED_AT,
					executor: "codex",
					currentCount: 4,
					current: [
						{
							id: STALE_WORK_1,
							title: "Stale task on renamed host",
							phase: "working",
						},
					],
				}),
			}),
		];

		// Verify summary keeps distinct reporter IDs even with coinciding lane IDs
		const mixedSummary = summarizeMachineActivity(
			"Aaron's MacBook",
			reports,
			NOW_MS,
		);
		expect(mixedSummary.liveReporterIds).toEqual([
			"3bf518a7ddaae74ef7a522330dc18a96",
		]);
		expect(mixedSummary.historicalReporterIds).toEqual([
			"6f010d0d6633cd451158bafcce0303e2",
		]);
		expect(mixedSummary.liveRuns.map((run) => run.id)).toEqual([FRESH_WORK_1]);
		expect(mixedSummary.liveMore).toBe(1);
		expect(mixedSummary.historicalCount).toBe(4);

		// Render OrganizationMachines and inspect DOM rows
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OrganizationMachines
						organizationId="org-1"
						reports={reports}
						now={NOW_MS}
					/>
				</QueryClientProvider>,
			);
		});
		await act(async () => new Promise((done) => setTimeout(done, 10)));

		const rows = [...host.querySelectorAll("tbody tr")];
		expect(rows).toHaveLength(2);

		const offlineRow = rows.find((row) =>
			row.textContent?.includes("Aarons-MacBook-Pro-2"),
		);
		expect(offlineRow).toBeDefined();
		expect(offlineRow?.textContent).toContain("Offline");
		expect(offlineRow?.textContent).toContain("Live activity unavailable");
		expect(offlineRow?.textContent).toContain(
			"Historical (stale): 15 in progress at last observation",
		);
		expect(offlineRow?.textContent).not.toContain("more reported");
		expect(offlineRow?.querySelectorAll("a")).toHaveLength(0);

		const onlineRow = rows.find((row) =>
			row.textContent?.includes("Aaron's MacBook"),
		);
		expect(onlineRow).toBeDefined();
		expect(onlineRow?.textContent).toContain("Online");
		expect(onlineRow?.textContent).toContain("Fresh active task");
		expect(onlineRow?.textContent).toContain("1 more reported");
		expect(onlineRow?.textContent).toContain(
			"Historical (stale): 4 in progress at last observation",
		);
		const onlineLinks = [...(onlineRow?.querySelectorAll("a") ?? [])].map((a) =>
			a.getAttribute("href"),
		);
		expect(onlineLinks).toEqual([`/work/items/${FRESH_WORK_1}`]);
		expect(onlineRow?.textContent).not.toContain("Stale task on renamed host");

		await act(async () => root.unmount());
		host.remove();
	});
});
