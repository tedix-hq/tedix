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
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { workDashboardReadyQueryOptions } from "@/lib/query-options/work";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import { WorkDashboardApp } from "./work-dashboard-app";

vi.mock("./decision-deck-app", () => ({ DecisionDeckApp: () => null }));
vi.mock("./work-operations-shared", () => ({
	useWorkPrincipalNames: () => new Map(),
}));

const projectId = "00000000-0000-4000-8000-000000000001";

function dashboardClient(ungroupedCount = 0) {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: Infinity,
				initialData: { data: [], items: [], projects: [] },
			},
		},
	});
	client.setQueryData(
		osQuery.workItems.list.queryOptions({
			input: { projectId, openOnly: true, withoutWorkGroup: true, limit: 1 },
		}).queryKey,
		{
			data: [],
			pagination: {
				total: ungroupedCount,
				limit: 1,
				offset: 0,
				hasMore: ungroupedCount > 1,
			},
		},
	);
	return client;
}

async function renderDashboard(client: QueryClient) {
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
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	onTestFinished(async () => {
		await act(async () => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	});
	await router.load();
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<RouterProvider router={router} />
			</QueryClientProvider>,
		),
	);
	return host;
}

it("counts reasons across all stuck Work and filters before limiting the list", async () => {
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
	const client = dashboardClient(3);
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
			item("agent-check", "Check waiting on an agent", [
				{ ...waiting, kind: "waiting_on_agent" },
			]),
		],
	});
	// A finished try exercises the agent filter during the initial render.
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
		osQuery.workItems.listAttemptProjection.queryOptions({
			input: { projectId, includeLaneState: false, limit: 100 },
		}).queryKey,
		{ data: [finishedTry], nextCursor: null, hasMore: false } as never,
	);
	client.setQueryData(workDashboardReadyQueryOptions({ projectId }).queryKey, {
		data: [],
		pagination: { total: 4, limit: 1, offset: 0, hasMore: true },
		readinessCounts: {
			ready: 4,
			notReady: 13,
			truncated: false,
			capabilityBlockers: [
				{
					capability: "work.scope authorization",
					count: 3,
					oldestWaitSince: oldDate,
					workItemId: projectId,
					grantPath: "Work owner: revise and accept the Work scope.",
				},
			],
		},
	});
	const host = await renderDashboard(client);
	const ungrouped = host.querySelector<HTMLAnchorElement>(
		'section[aria-labelledby="dash-epics"] a[href*="group=none"]',
	);
	expect(ungrouped?.textContent).toBe("3 open items are in no work group");
	expect(ungrouped?.getAttribute("href")).toBe(
		`/work?tab=planned&status=open&group=none&project=${projectId}`,
	);

	const ready = [...host.querySelectorAll("a")].find(
		(link) => link.textContent === "Ready to start",
	)!;
	const readyLink = new URL(ready.href);
	expect(readyLink.pathname).toBe("/work");
	expect(Object.fromEntries(readyLink.searchParams)).toEqual({
		tab: "planned",
		status: "accepted",
		readiness: "ready",
		project: projectId,
	});
	expect(ready.parentElement?.nextElementSibling?.textContent).toBe("4");
	const blockers = host.querySelector(
		'section[aria-labelledby="dash-capability-blockers"]',
	);
	expect(blockers?.textContent).toContain("work.scope authorization · 3 items");
	expect(blockers?.textContent).toContain(
		"Work owner: revise and accept the Work scope.",
	);
	expect(blockers?.querySelector("a")?.getAttribute("href")).toBe(
		`/work/items/${projectId}`,
	);

	const stuck = host.querySelector('section[aria-labelledby="dash-stuck"]')!;
	const reason = (label: string) =>
		[...stuck.querySelectorAll("button")].find(
			(button) => button.textContent === label,
		)!;
	const visibleTitles = () =>
		[...stuck.querySelectorAll("ul a")].map((link) => link.textContent);

	expect(visibleTitles()).toHaveLength(12);
	expect(visibleTitles()).not.toContain("Waiting Work");
	await act(async () => reason("Waiting on a person 2").click());
	expect(reason("Waiting on a person 2").getAttribute("aria-pressed")).toBe(
		"true",
	);
	expect(visibleTitles()).toEqual(["Paused Work 0", "Waiting Work"]);
	await act(async () => reason("Waiting on an agent 1").click());
	expect(visibleTitles()).toEqual(["Check waiting on an agent"]);
	expect(reason("Deferred 12")).toBeDefined();
	await act(async () => reason("All 14").click());
	expect(visibleTitles()).toHaveLength(12);
});

it("reports cancelled Work separately and uses eligible Work for the meter and pace", async () => {
	const now = Date.now();
	const day = 86_400_000;
	const openedAt = new Date(now - 72 * day).toISOString();
	const client = dashboardClient();
	const listKey = osQuery.workItems.listCases.queryOptions({
		input: {
			projectId,
			stages: ["investigating", "planning", "executing", "monitoring"],
			limit: 50,
		},
	}).queryKey;
	const cancelledGroupId = "1afef8b8-b921-4af7-90b2-a0db1722e848";
	const mixedGroup = {
		id: "1afef8b8-b921-4af7-90b2-a0db1722e847",
		orgId: "4b2fcd0f-c968-4db8-a5ca-604dcbf04676",
		projectId,
		objectiveId: null,
		kind: "delivery",
		title: "Example group",
		description: null,
		stage: "executing",
		accountableOwnerType: "system",
		accountableOwnerId: "example",
		openedAt,
		targetResolutionAt: new Date(now + 28 * day).toISOString(),
		proofRef: null,
		closedAt: null,
		createdAt: openedAt,
		updatedAt: null,
		version: 1,
		openItemCount: 1,
		finishedItemCount: 1,
		cancelledItemCount: 1,
		totalItemCount: 2,
	} as const;
	client.setQueryData(listKey, {
		data: [
			mixedGroup,
			{
				...mixedGroup,
				id: cancelledGroupId,
				title: "All-cancelled group",
				openItemCount: 0,
				finishedItemCount: 0,
				cancelledItemCount: 3,
				totalItemCount: 0,
			},
		],
		nextCursor: null,
	});
	const host = await renderDashboard(client);
	const groupRow = (id: string) =>
		host.querySelector(`a[href="/work/cases/${id}"]`)?.closest("li");
	const group = groupRow(mixedGroup.id);
	const cancelledGroup = groupRow(cancelledGroupId);
	expect(group?.textContent).toContain("1 of 2 finished, 1 cancelled");
	expect(group?.textContent).toContain("Behind");
	expect(
		group?.querySelector('[role="meter"]')?.getAttribute("aria-valuenow"),
	).toBe("50");
	expect(cancelledGroup?.textContent).toContain(
		"All 3 linked items were cancelled",
	);
	expect(cancelledGroup?.querySelector('[role="meter"]')).toBeNull();
});
