import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import { workHomeSearch } from "@/lib/work-home-search";
import { STALLED_AFTER_HOURS } from "./work-in-progress";
import { useNeedsYouList, WorkNeedsYou } from "./work-needs-you";
import { WorkPage } from "./work-page";

const { getProject, useDeckCount, useWorkApps } = vi.hoisted(() => ({
	getProject: vi.fn(),
	useDeckCount: vi.fn(),
	useWorkApps: vi.fn<() => unknown>(() => ({ apps: [], pending: false })),
}));
const laterProjectId = "00000000-0000-4000-8000-000000000101";

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "projects"
					? { get: getProject, list: actual.osApi.projects.list }
					: Reflect.get(target, key),
		}),
	};
});

vi.mock("@/lib/use-deck-count", () => ({ useDeckCount }));

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: { role: "member" } } }),
}));

vi.mock("@/lib/use-work-apps", async (original) => ({
	...(await original<typeof import("@/lib/use-work-apps")>()),
	useWorkApps,
}));

vi.mock("./work-view-controls", () => ({ WorkViewControls: () => null }));

vi.mock("./work-approvals", () => ({
	WorkApprovalsPage: ({ view }: { view?: string }) => (
		<div data-testid="approvals-page">{view}</div>
	),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it.each([
	{ name: "the installed deck config is invalid", invalid: true },
	{ name: "the deck queue fails to load", invalid: false },
])("opens In progress on bare /work when $name", async ({ invalid }) => {
	useWorkApps.mockReturnValue({
		apps: invalid
			? [{ role: "deck", manifest: { config: { version: 2 } } }]
			: [],
		pending: false,
	});
	useDeckCount.mockReturnValue({
		requests: [],
		work: [],
		approvals: {},
		factoryCount: 0,
		queuePending: true,
		queueFailed: !invalid,
	});
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(workMapQueryOptions(STALLED_AFTER_HOURS).queryKey, {
		organizationId: "",
		readAt: "2026-12-01T00:00:00Z",
		stalledAfterHours: STALLED_AFTER_HOURS,
		truncated: false,
		objectives: [],
		projects: [],
		epics: [],
		items: [],
		lanes: [],
		notMoving: [],
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkPage search={workHomeSearch({})} navigate={() => {}} />
				</QueryClientProvider>,
			);
		});
		expect(
			host.querySelector('[aria-label="In progress"][aria-pressed="true"]'),
		).not.toBeNull();
		expect(host.textContent).toContain("Nothing is in progress");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		useWorkApps.mockReset();
		useDeckCount.mockReset();
	}
});

it("shows the project name for Needs you rows outside the first 100 projects", async () => {
	useDeckCount.mockReturnValue({
		requests: [
			{
				request: {
					id: "project-question",
					kind: "question",
					subject: "Which date works?",
					metadata: {},
					projectId: laterProjectId,
				},
				askedBy: "Morgan",
			},
		],
		work: [
			{
				proposal: { id: "project-start" },
				workItem: {
					title: "Plan the launch",
					projectId: laterProjectId,
				},
			},
		],
		approvals: {},
		factoryCount: 0,
	});
	const project = {
		id: laterProjectId,
		name: "Project 101",
		orgId: "test-org",
		key: "P101",
		status: "active" as const,
		description: null,
		leadTediId: null,
		ownerUserId: null,
		objectiveId: null,
		targetDate: null,
		metadata: null,
		createdAt: "2026-12-01T00:00:00Z",
		updatedAt: null,
		archivedAt: null,
		archivedFromStatus: null,
	};
	getProject.mockResolvedValue({ ...project, objective: null });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(projectListQueryOptions(100).queryKey, {
		data: Array.from({ length: 100 }, (_, index) => ({
			...project,
			id: `project-${index + 1}`,
			key: `P${index + 1}`,
			name: `Project ${index + 1}`,
		})),
		pagination: { limit: 100, offset: 0, total: 101, hasMore: true },
	});
	function NeedsYou() {
		const search = workHomeSearch({ tab: "needs-you" });
		const list = useNeedsYouList(search);
		return <WorkNeedsYou list={list} search={search} navigate={() => {}} />;
	}
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<NeedsYou />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => {
			const details = Array.from(
				host.querySelectorAll("tbody tr"),
				(row) => row.querySelector("td p")?.textContent,
			);
			expect(details).toEqual([project.name, project.name]);
		});
		expect(getProject).toHaveBeenCalledExactlyOnceWith(
			{ id: project.id },
			expect.anything(),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		useDeckCount.mockReset();
		host.remove();
	}
});

it("orders missing and invalid dates by key regardless of queue order", async () => {
	const approvals = [
		{ id: "c", description: "Missing C", createdAt: null },
		{ id: "a", description: "Invalid A", createdAt: "not a date" },
		{ id: "b", description: "Missing B", createdAt: null },
		{ id: "d", description: "Older", createdAt: "2026-12-12T12:00:00Z" },
		{ id: "e", description: "Newer", createdAt: "2026-12-13T12:00:00Z" },
	];
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData(projectListQueryOptions(100).queryKey, {
		data: [],
		pagination: { limit: 100, offset: 0, total: 0, hasMore: false },
	});
	function Queue() {
		const list = useNeedsYouList();
		return (
			<WorkNeedsYou
				search={{ tab: "needs-you" }}
				navigate={() => {}}
				list={list}
			/>
		);
	}

	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		for (const data of [approvals, approvals.toReversed()]) {
			useDeckCount.mockReturnValue({
				requests: [],
				work: [],
				approvals: { data: { data } },
				factoryCount: 0,
			});
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<Queue />
					</QueryClientProvider>,
				);
			});
			expect(
				Array.from(
					host.querySelectorAll("tbody tr td:first-child a"),
					(link) => link.textContent,
				),
			).toEqual(["Invalid A", "Missing B", "Missing C", "Newer", "Older"]);
		}
	} finally {
		await act(async () => root.unmount());
		client.clear();
		useDeckCount.mockReset();
	}
});

it("links the Work held by each question and sorts by the number of items", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const rows = [
		{
			key: "newer",
			type: "questions" as const,
			title: "Newer question",
			detail: null,
			at: "2026-12-13T12:00:00Z",
			href: "/work/interactions/newer",
			blockedWorkItems: [{ id: "first", title: "First Work" }],
		},
		{
			key: "older",
			type: "questions" as const,
			title: "Older question",
			detail: null,
			at: "2026-12-12T12:00:00Z",
			href: "/work/interactions/older",
			blockedWorkItems: [
				{ id: "second", title: "Second Work" },
				{ id: "third", title: "Third Work" },
			],
		},
	];
	try {
		await act(async () => {
			root.render(
				<WorkNeedsYou
					search={{ tab: "needs-you" }}
					navigate={() => {}}
					list={{
						rows,
						counts: { decisions: 0, approvals: 0, questions: 2, proposed: 0 },
						total: 2,
						scoped: false,
						more: false,
						ready: true,
						failed: false,
						retry: () => {},
					}}
				/>,
			);
		});
		const renderedRows = () => Array.from(host.querySelectorAll("tbody tr"));
		expect(renderedRows()[0]?.textContent).toContain("Newer question");
		const sort = host.querySelector<HTMLElement>('[aria-label="Sort"]')!;
		await act(async () => sort.click());
		const option = Array.from(
			document.body.querySelectorAll<HTMLElement>('[role="option"]'),
		).find((element) => element.textContent === "Most Work blocked")!;
		await act(async () => option.click());
		const first = renderedRows()[0];
		expect(first?.textContent).toContain("Older question");
		expect(first?.textContent).toContain("Blocks 2 Work Items");
		expect(
			Array.from(first!.querySelectorAll('a[href^="/work/items/"]'), (link) =>
				link.getAttribute("href"),
			),
		).toEqual(["/work/items/second", "/work/items/third"]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("picks the Approvals part from the toolbar and keeps it in the Work URL", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const navigate = vi.fn();
	const list = {
		rows: [],
		counts: { decisions: 0, approvals: 3, questions: 0, proposed: 0 },
		total: 3,
		scoped: false,
		more: false,
		ready: true,
		failed: false,
		retry: () => {},
	};
	try {
		await act(async () => {
			root.render(
				<WorkNeedsYou
					search={workHomeSearch({ tab: "needs-you", type: "approvals" })}
					navigate={navigate}
					list={list}
				/>,
			);
		});
		expect(host.querySelector('[role="tablist"]')).toBeNull();
		const picker = host.querySelector<HTMLElement>(
			'[aria-label="Approvals view"]',
		)!;
		expect(picker.textContent).toContain("Waiting 3");
		await act(async () => picker.click());
		const option = Array.from(
			document.body.querySelectorAll<HTMLElement>('[role="option"]'),
		).find((element) => element.textContent === "History")!;
		await act(async () => option.click());
		expect(navigate).toHaveBeenCalledWith({
			tab: "needs-you",
			type: "approvals",
			approvals: "history",
		});
		const reloaded = workHomeSearch({
			tab: "needs-you",
			type: "approvals",
			approvals: "history",
		});
		expect(reloaded.approvals).toBe("history");
		expect(workHomeSearch({ approvals: "bogus" }).approvals).toBeUndefined();
		await act(async () => {
			root.render(
				<WorkNeedsYou search={reloaded} navigate={navigate} list={list} />,
			);
		});
		await vi.waitFor(() =>
			expect(
				host.querySelector('[data-testid="approvals-page"]')?.textContent,
			).toBe("history"),
		);
		expect(
			host.querySelector<HTMLElement>('[aria-label="Approvals view"]')!
				.textContent,
		).toContain("History");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
