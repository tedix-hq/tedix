import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import type {
	WorkMapItem,
	WorkMapSignal,
} from "@tedix/api-contract/schemas/work-map";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { osQuery, workMapQueryOptions } from "@/lib/os-query-options";
import { WorkDashboardApp } from "./work-dashboard-app";

vi.mock("./decision-deck-app", () => ({ DecisionDeckApp: () => null }));
vi.mock("./work-operations-shared", () => ({
	useWorkPrincipalNames: () => new Map(),
}));

it("counts reasons across all stuck Work and filters before limiting the list", async () => {
	const projectId = "00000000-0000-4000-8000-000000000001";
	const oldDate = "2026-01-01T00:00:00Z";
	const newDate = "2026-01-02T00:00:00Z";
	const actor = { type: "unassigned" } as const;
	const deferred: WorkMapSignal = {
		kind: "held",
		reason: "Paused",
		since: oldDate,
		actor,
	};
	const waiting: WorkMapSignal = {
		kind: "waiting_on_person",
		reason: "Waiting for an answer",
		since: newDate,
		actor,
	};
	const item = (
		id: string,
		title: string,
		signals: WorkMapSignal[],
	): WorkMapItem => ({
		id,
		title,
		projectId,
		signals,
		disposition: "accepted",
		priority: "normal",
		parentId: null,
		objectiveId: null,
		executor: null,
		attemptState: null,
		lastEventAt: null,
	});
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity } },
	});
	client.setQueryData(workMapQueryOptions(12).queryKey, {
		organizationId: "test-org",
		readAt: newDate,
		stalledAfterHours: 12,
		truncated: false,
		projects: [{ id: projectId, name: "Engineering", objectiveId: null }],
		objectives: [],
		epics: [],
		lanes: [],
		notMoving: [],
		items: [
			...Array.from({ length: 12 }, (_, index) =>
				item(
					`paused-${index}`,
					`Paused Work ${index}`,
					index === 0 ? [deferred, waiting, deferred] : [deferred],
				),
			),
			item("waiting", "Waiting Work", [waiting]),
		],
	});
	const empty = { data: [], nextCursor: null, hasMore: false };
	client.setQueryData(
		osQuery.workItems.listCases.queryOptions({
			input: {
				projectId,
				stages: ["investigating", "planning", "executing", "monitoring"],
				limit: 50,
			},
		}).queryKey,
		empty,
	);
	const attempts = { projectId, includeLaneState: false, limit: 100 };
	for (const input of [
		{
			...attempts,
			runtimeStates: ["queued", "running", "waiting", "retrying"] as (
				| "queued"
				| "running"
				| "waiting"
				| "retrying"
			)[],
		},
		attempts,
		{ ...attempts, outcomes: ["landed_unverified" as const] },
	]) {
		// One finished try, so the typical-minutes pass reads the agent filter.
		const finishedTry = {
			workItem: { id: "done", projectId, workKind: "coding" },
			attempt: {
				executorType: "codex",
				executorId: null,
				metadata: {},
				attemptNumber: 1,
				startedAt: oldDate,
				finishedAt: newDate,
				outcome: "succeeded",
			},
		};
		client.setQueryData(
			osQuery.workItems.listAttemptProjection.queryOptions({ input }).queryKey,
			input === attempts ? ({ ...empty, data: [finishedTry] } as never) : empty,
		);
	}
	client.setQueryData(
		osQuery.workItems.listRecoveryProjection.queryOptions({
			input: { projectId, limit: 100 },
		}).queryKey,
		{ ...empty, observedAt: newDate },
	);
	const page = osQuery.workItems.list.queryOptions({
		input: { projectId, openOnly: true, withoutWorkGroup: true, limit: 1 },
	});
	client.setQueryData(page.queryKey, {
		data: [],
		pagination: { total: 3, limit: 1, offset: 0, hasMore: true },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const router = createRouter({
		history: createMemoryHistory(),
		routeTree: createRootRoute({
			component: () => (
				<WorkDashboardApp
					config={{
						workView: "dashboard",
						scope: { kind: "project", projectId },
						stalledAfterHours: 12,
					}}
				/>
			),
		}),
	});
	await router.load();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<RouterProvider router={router} />
				</QueryClientProvider>,
			),
		);
		const ungrouped = host.querySelector<HTMLAnchorElement>(
			'section[aria-labelledby="dash-epics"] a[href*="group=none"]',
		);
		expect(ungrouped?.textContent).toBe("3 open items are in no work group");
		expect(ungrouped?.getAttribute("href")).toBe(
			`/work?tab=planned&status=open&group=none&project=${projectId}`,
		);
		const stuck = host.querySelector('section[aria-labelledby="dash-stuck"]')!;
		const reason = (label: string) =>
			[...stuck.querySelectorAll("button")].find(
				(button) => button.textContent === label,
			)!;
		const visibleTitles = () =>
			[...stuck.querySelectorAll("ul a")].map((link) => link.textContent);

		expect(reason("Deferred 12")).toBeDefined();
		expect(visibleTitles()).toHaveLength(12);
		expect(visibleTitles()).not.toContain("Waiting Work");
		await act(async () => reason("Waiting on a person 2").click());
		expect(reason("Waiting on a person 2").getAttribute("aria-pressed")).toBe(
			"true",
		);
		expect(visibleTitles()).toEqual(["Paused Work 0", "Waiting Work"]);
		expect(reason("Deferred 12")).toBeDefined();
		await act(async () => reason("All 13").click());
		expect(visibleTitles()).toHaveLength(12);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});
