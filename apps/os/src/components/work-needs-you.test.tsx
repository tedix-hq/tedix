import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { workItemsAwaitingMyApprovalQueryOptions } from "@/lib/query-options/work-detail";
import {
	orgGraphHealthQueryOptions,
	workGraphHealthQueryOptions,
	workItemsReadinessQueryOptions,
	workTriageQueryOptions,
} from "@/lib/query-options/work";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import { runningWorkQueryOptions } from "@/lib/running-work";
import { absoluteTime } from "@/lib/time";
import { workHomeSearch } from "@/lib/work-home-search";
import {
	unreadListQueryOptions,
	workspaceChatApprovalsQueryOptions,
} from "@/lib/workspace-unread";
import {
	orgGraphHealthFor,
	WORK_GRAPH_HEALTH,
	WORK_ITEMS,
} from "../../dev/local-fixtures/work";
import { NeedsYouCard } from "./needs-you-card";
import { UnreadPage } from "./unread-page";
import { useNeedsYouList, WorkNeedsYou } from "./work-needs-you";
import { WorkNeedsYouCount } from "./work-needs-you-count";
import { WorkPage } from "./work-page";

const { access, listProjects, useDeckCount, useWorkApps } = vi.hoisted(() => ({
	access: { role: "member" },
	listProjects: vi.fn(),
	useDeckCount: vi.fn(),
	useWorkApps: vi.fn<() => unknown>(() => ({ apps: [], pending: false })),
}));
const graphApi = vi.hoisted(() => ({
	getWorkGraphHealth: vi.fn(),
	getOrgGraphHealth: vi.fn(),
	runWorkGraphSteward: vi.fn(),
}));
const rulesApi = vi.hoisted(() => ({
	listPendingApprovals: vi.fn(),
	approve: vi.fn(),
	retire: vi.fn(),
}));

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) => {
				if (key === "projects") return { get: vi.fn(), list: listProjects };
				if (key === "rules") return rulesApi;
				if (key === "workItems")
					return new Proxy(actual.osApi.workItems, {
						get: (workItems, method) =>
							Object.hasOwn(graphApi, method)
								? Reflect.get(graphApi, method)
								: Reflect.get(workItems, method),
					});
				return Reflect.get(target, key);
			},
		}),
	};
});

vi.mock("@/lib/use-deck-count", () => ({ useDeckCount }));

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { role: access.role, permissions: ["os:approve"] } },
		isPending: false,
	}),
}));

vi.mock("@/lib/use-work-apps", async (original) => ({
	...(await original<typeof import("@/lib/use-work-apps")>()),
	useWorkApps,
}));

vi.mock("./activity-owner-overview", () => ({
	ActivityOwnerOverview: () => <div data-testid="overview" />,
}));
vi.mock("./work-role-app", () => ({
	WorkRoleApp: ({ role }: { role: string }) => <div data-testid={role} />,
}));
vi.mock("./work-view-controls", () => ({ WorkViewControls: () => null }));

vi.mock("./work-approvals", () => ({
	WorkApprovalsPage: ({ view }: { view?: string }) => (
		<div data-testid="approvals-page">{view}</div>
	),
}));

const review = {
	decisionMode: "approve_or_reject",
	timeout: { expired: false },
};
const emptyQueue = { requests: [], work: [], approvals: {}, factoryCount: 0 };
let client: QueryClient;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useDeckCount.mockReturnValue(emptyQueue);
	rulesApi.listPendingApprovals.mockResolvedValue({
		rules: [],
		nextOffset: null,
	});
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	client.clear();
	listProjects.mockReset();
	for (const request of Object.values(graphApi)) request.mockReset();
	for (const request of Object.values(rulesApi)) request.mockReset();
	useDeckCount.mockReset();
	useWorkApps.mockReset();
	access.role = "member";
	vi.unstubAllGlobals();
});

async function render(view: ReactNode) {
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>{view}</QueryClientProvider>,
		);
	});
}

function NeedsYou({
	search = { tab: "needs-you" },
	navigate = () => {},
}: Partial<Pick<ComponentProps<typeof WorkNeedsYou>, "search" | "navigate">>) {
	const list = useNeedsYouList(search);
	return <WorkNeedsYou list={list} search={search} navigate={navigate} />;
}

async function chooseOption(label: string, name: string) {
	const picker = host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
	await act(async () => picker.click());
	const option = Array.from(
		document.body.querySelectorAll<HTMLElement>('[role="option"]'),
	).find((element) => element.textContent === name)!;
	await act(async () => option.click());
}

it("promotes a question blocking work before the Home cutoff and keeps Inbox chronological", async () => {
	client.setDefaultOptions({ queries: { enabled: false } });
	const requests = Array.from({ length: 6 }, (_, i) => ({
		request: {
			id: String(i),
			kind: "question",
			subject: `Question ${i}?`,
			metadata: {},
			requestedAt: new Date(2020, 0, i + 1).toISOString(),
			dueAt: i === 0 ? "2020-01-02T00:00:00Z" : null,
		},
		blockedWorkItems:
			i === 0
				? [
						{ id: "a", title: "A" },
						{ id: "b", title: "B" },
					]
				: [],
	}));
	client.setQueryData(workspaceChatApprovalsQueryOptions().queryKey, {
		chats: [],
		partial: false,
	});
	useDeckCount.mockReturnValue({ ...emptyQueue, requests });
	const links = () =>
		Array.from(host.querySelectorAll("li a"), (a) => a.getAttribute("href"));
	await render(<NeedsYouCard limit={5} prioritize />);
	expect(links()).toEqual(
		[0, 5, 4, 3, 2].map((id) => `/work/interactions/${id}`),
	);
	expect(host.textContent).toContain("Overdue · Blocks 2 tasks");
	await render(<NeedsYouCard limit={10} />);
	expect(links()[0]).toBe("/work/interactions/5");
	expect(host.textContent).toContain("Overdue · Blocks 2 tasks");
});

it("keeps four same-title Home failures linked to their own time and run", async () => {
	access.role = "admin";
	client.setDefaultOptions({ queries: { enabled: false } });
	const failures = Array.from({ length: 4 }, (_, i) => ({
		...WORK_ITEMS[0]!,
		disposition: "proposed" as const,
		projectId: null,
		id: `work-${i}`,
		title: "Skill run failed: Daily report",
		createdAt: `2026-12-28T12:0${i}:00Z`,
		metadata: {
			source: "skills.reconcile.skillRunFailed",
			skillRunId: `run-${i}`,
			errorPreview: "WorkflowToolsRefused: WORKFLOW_TOOLS_REFUSED",
		},
	}));
	client.setQueryData(workTriageQueryOptions().queryKey, {
		data: failures,
		queues: [{ projectId: null, count: failures.length }],
		snoozed: 0,
		pagination: {
			total: failures.length,
			limit: 100,
			offset: 0,
			hasMore: false,
		},
	});
	client.setQueryData(workspaceChatApprovalsQueryOptions().queryKey, {
		chats: [],
		partial: false,
	});
	await render(<NeedsYouCard limit={5} prioritize />);
	await vi.waitFor(() => expect(host.querySelectorAll("li a")).toHaveLength(4));
	// A proposal holds nobody up, so it is listed but not counted.
	expect(host.querySelector("h2 + *")).toBeNull();
	const links = Array.from(host.querySelectorAll("li a"));
	for (const [index, failure] of failures.reverse().entries()) {
		const link = links[index]!;
		expect(link.getAttribute("href")).toBe(`/work/items/${failure.id}`);
		expect(link.textContent).toContain(failure.title);
		expect(link.textContent).toContain(absoluteTime(failure.createdAt));
		expect(link.textContent).toContain(`Run ${failure.metadata.skillRunId}`);
	}
	expect(links[0]?.textContent).toContain(
		"Access to a tool it needs was refused.",
	);
	expect(links[0]?.textContent).toContain(
		"Accept: Adds the task to Accepted work. The skill does not run again. Decline: Closes the alert.",
	);
	expect(links[0]?.textContent).toContain(
		"Recommended: Review the failed run before deciding.",
	);
	expect(links[0]?.textContent).not.toContain("WORKFLOW_TOOLS_REFUSED");
	await render(<NeedsYou />);
	expect(host.querySelector("tbody")?.textContent).toContain(
		"Access to a tool it needs was refused.",
	);
});

it("shows the same number in the sidebar, on Home and in the Work list", async () => {
	client.setDefaultOptions({ queries: { enabled: false } });
	useDeckCount.mockReturnValue({
		...emptyQueue,
		requests: [
			{
				request: {
					id: "ask",
					kind: "question",
					subject: "Which pier opens first?",
					metadata: {},
					requestedAt: "2026-12-28T12:00:00Z",
				},
			},
		],
	});
	client.setQueryData(workspaceChatApprovalsQueryOptions().queryKey, {
		chats: [
			{
				workspaceId: "ws",
				workspaceName: "Harbour",
				conversationId: "chat",
				conversationTitle: "Opening plan",
				approvalId: "approval",
				title: "Send the plan",
				count: 1,
				at: "2026-12-28T13:00:00Z",
			},
		],
		partial: false,
	});
	await render(
		<>
			<WorkNeedsYouCount />
			<NeedsYouCard limit={5} />
			<NeedsYou />
		</>,
	);
	expect(host.querySelector('[aria-label="2 need you"]')?.textContent).toBe(
		"2",
	);
	expect(host.querySelector("[data-needs-you] h2 + *")?.textContent).toBe("2");
	expect(rowTitles()).toEqual(["Send the plan", "Which pier opens first?"]);
});

function rowTitles() {
	return Array.from(
		host.querySelectorAll("tbody tr"),
		(row) => row.querySelector("a")?.textContent,
	);
}

it("links a handed-in result from Home and Work and keeps the Inbox review actions", async () => {
	client.setDefaultOptions({ queries: { enabled: false } });
	const item = {
		...WORK_ITEMS[0]!,
		executorType: "human" as const,
		handedInAt: "2026-12-28T12:00:00Z",
		latestAttempt: null,
	};
	const { queryKey } = workItemsAwaitingMyApprovalQueryOptions();
	const pagination = { total: 1, limit: 50, offset: 0, hasMore: false };
	client.setQueryData(queryKey, { data: [item], pagination });
	client.setQueryData(workspaceChatApprovalsQueryOptions().queryKey, {
		chats: [],
		partial: false,
	});
	await render(<NeedsYou />);
	expect(rowTitles()).toEqual([item.title]);
	await render(<NeedsYouCard limit={5} prioritize />);
	expect(
		host.querySelector(`a[href="/work/items/${item.id}"]`)?.textContent,
	).toContain(item.title);
	expect(host.querySelector("[data-approval-card]")).toBeNull();
	await render(<UnreadPage />);
	expect(host.querySelectorAll("[data-approval-card]")).toHaveLength(1);
	expect(host.querySelector("[data-needs-you] > *")?.textContent).toContain(
		"Needs you1",
	);
	expect(host.textContent).toContain("Finish task");
	expect(host.textContent).toContain("Send back");
	expect(host.querySelector(`a[href="/work/items/${item.id}"]`)).not.toBeNull();
	await act(async () => {
		client.setQueryData(queryKey, {
			data: [],
			pagination: { ...pagination, total: 0 },
		});
	});
	await vi.waitFor(() =>
		expect(host.textContent).toContain("Nothing needs you"),
	);
	expect(host.querySelector(`[href="/work/items/${item.id}"]`)).toBeNull();
});

it("puts unread document comments between Inbox review actions and waiting proposals", async () => {
	access.role = "admin";
	client.setDefaultOptions({ queries: { enabled: false } });
	const occurredAt = "2026-12-28T12:00:00Z";
	const item = WORK_ITEMS[0]!;
	const pagination = { total: 1, limit: 50, offset: 0, hasMore: false };
	client.setQueryData(workItemsAwaitingMyApprovalQueryOptions().queryKey, {
		data: [
			{
				...item,
				executorType: "human",
				handedInAt: occurredAt,
				latestAttempt: null,
			},
		],
		pagination,
	});
	client.setQueryData(workTriageQueryOptions().queryKey, {
		data: [
			{
				...item,
				id: "waiting-proposal",
				disposition: "proposed",
				projectId: null,
				title: "Draft a proposal",
			},
		],
		queues: [{ projectId: null, count: 1 }],
		snoozed: 0,
		pagination,
	});
	client.setQueryData(workspaceChatApprovalsQueryOptions().queryKey, {
		chats: [],
		partial: false,
	});
	client.setQueryData(unreadListQueryOptions().queryKey, {
		total: 1,
		groups: [
			{
				workspaceId: "workspace",
				workspaceName: "Team workspace",
				latestAt: occurredAt,
				items: [
					{
						id: "comment",
						kind: "file_comment",
						byAgent: false,
						actorId: "colleague",
						outputId: "document",
						title: "Launch notes",
						occurredAt,
					},
				],
			},
		],
	});
	await render(<UnreadPage />);
	await vi.waitFor(() => {
		const text = host.textContent ?? "";
		expect(text).toMatch(
			/Finish task.*Unread notices.*Launch notes.*Can wait.*Draft a proposal/s,
		);
	});
});

it.each([
	{ label: "Approve", mutation: "approve" },
	{ label: "Decline", mutation: "retire" },
] as const)(
	"clears a pending Inbox rule after $label",
	async ({ label, mutation }) => {
		client.setDefaultOptions({ queries: { enabled: false } });
		rulesApi.listPendingApprovals.mockResolvedValue({
			rules: [
				{
					id: "rule-1",
					text: "Include the task link.",
					revision: 2,
					authorName: "Casey Reed",
				},
			],
			nextOffset: null,
		});
		rulesApi[mutation].mockImplementation(async () => {
			rulesApi.listPendingApprovals.mockResolvedValue({
				rules: [],
				nextOffset: null,
			});
		});
		await render(<UnreadPage />);
		expect(rulesApi.listPendingApprovals).not.toHaveBeenCalled();
		access.role = "owner";
		await render(<UnreadPage />);
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Written by Casey Reed"),
		);
		expect(host.textContent).toContain("Rule waiting: Include the task link.");
		const action = Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent === label,
		)!;
		await act(async () => action.click());
		expect(rulesApi[mutation]).toHaveBeenCalledWith(
			{ ruleId: "rule-1", expectedRevision: 2 },
			expect.anything(),
		);
		await vi.waitFor(() =>
			expect(host.textContent).not.toContain("Rule waiting:"),
		);
	},
);

it.each([
	{ role: "viewer", code: "FORBIDDEN", warns: false },
	{ role: "viewer", code: "SERVICE_UNAVAILABLE", warns: true },
	{ role: "admin", code: "FORBIDDEN", warns: true },
])(
	"keeps an allowed request on Home when chat approvals answer $code to a $role",
	async ({ role, code, warns }) => {
		access.role = role;
		useWorkApps.mockReturnValue({ apps: [], pending: false });
		useDeckCount.mockReturnValue({
			...emptyQueue,
			requests: [
				{
					request: {
						id: "allowed",
						kind: "question",
						subject: "Which date suits you?",
						metadata: {},
						requestedAt: "2026-12-27T12:00:00.000Z",
					},
				},
			],
		});
		const { queryKey } = workspaceChatApprovalsQueryOptions();
		await client
			.fetchQuery({
				queryKey,
				queryFn: async () => {
					throw Object.assign(new Error("Refused"), { code });
				},
			})
			.catch(() => undefined);
		client.setDefaultOptions({
			queries: { enabled: false, retryOnMount: false },
		});
		await render(<NeedsYouCard limit={5} />);
		expect(host.textContent).toContain("Which date suits you?");
		expect(
			host.textContent?.includes("Some requests could not be loaded"),
		).toBe(warns);
		expect(host.textContent?.includes("organization admin")).toBe(
			warns && code === "FORBIDDEN",
		);
	},
);

it.each([
	["Overview", "overview"],
	["Updates", "feed"],
])("opens %s independently of a filtered queue", async (label, surface) => {
	client.setDefaultOptions({ queries: { enabled: false } });
	const navigate = vi.fn();
	await render(
		<WorkPage
			search={workHomeSearch({ tab: "in-progress", q: "release" })}
			navigate={navigate}
		/>,
	);
	expect(host.querySelector('[data-testid="feed"]')).toBeNull();
	await act(async () =>
		[...host.querySelectorAll<HTMLElement>('[role="tab"]')]
			.find((tab) => tab.textContent === label)!
			.click(),
	);
	const next = workHomeSearch(navigate.mock.calls[0]![0]);
	expect(next.q).toBe("release");
	await render(<WorkPage search={next} navigate={navigate} />);
	expect(host.querySelector(`[data-testid="${surface}"]`)).not.toBeNull();
});

it("shows and refreshes graph health on Work without an installed feed app", async () => {
	access.role = "admin";
	client.setDefaultOptions({
		queries: { enabled: false, staleTime: Infinity },
	});
	client.setQueryData(workTriageQueryOptions().queryKey, {
		data: [],
		pagination: { total: 0, limit: 100, offset: 0, hasMore: false },
		queues: [],
		snoozed: 0,
	});
	client.setQueryDefaults(workGraphHealthQueryOptions().queryKey, {
		enabled: true,
	});
	client.setQueryDefaults(orgGraphHealthQueryOptions().queryKey, {
		enabled: true,
	});
	const healthy = {
		...WORK_GRAPH_HEALTH,
		duplicates: [],
		idleAccepted: [],
		expiredAttempts: [],
		counts: {
			duplicateClusters: 0,
			duplicateItems: 0,
			idleAccepted: 0,
			naming: 0,
			expiredAttempts: 0,
		},
	};
	const orgHealth = orgGraphHealthFor(undefined, 5);
	graphApi.getWorkGraphHealth
		.mockResolvedValueOnce(WORK_GRAPH_HEALTH)
		.mockResolvedValue(healthy);
	graphApi.getOrgGraphHealth.mockResolvedValue(orgHealth);
	graphApi.runWorkGraphSteward.mockResolvedValue({
		actions: {
			linkedDuplicateRelations: 1,
			flaggedNaming: 0,
			flaggedExpiredAttempts: 0,
		},
	});

	const region = () => host.querySelector('[aria-label="Work graph health"]');
	const tidyUp = () =>
		Array.from(region()?.querySelectorAll("button") ?? []).find(
			(button) => button.textContent === "Tidy up",
		);
	await render(<WorkPage search={workHomeSearch({})} navigate={() => {}} />);
	await act(async () =>
		vi.waitFor(() => {
			expect(region()?.textContent).toContain("Likely duplicate tasks");
			expect(region()?.textContent).toContain("Stale tasks");
			expect(
				region()?.querySelector('[aria-label="Top blockers"]')?.textContent,
			).toContain(
				`${orgHealth.rootBlockers[0]!.downstreamBlockedCount} blocked`,
			);
		}),
	);
	const run = tidyUp();
	expect(run).toBeDefined();
	await act(async () => run?.click());
	await act(async () =>
		vi.waitFor(() => {
			expect(graphApi.runWorkGraphSteward).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ apply: true }),
			);
			expect(graphApi.getWorkGraphHealth).toHaveBeenCalledTimes(2);
			expect(graphApi.getOrgGraphHealth).toHaveBeenCalledTimes(2);
			expect(tidyUp()).toBeUndefined();
			expect(region()?.textContent).toContain("Tidied up");
		}),
	);
});

it.each([
	{ name: "the installed deck config is invalid", invalid: true },
	{ name: "the deck queue fails to load", invalid: false },
])("opens Overview on bare /work when $name", async ({ invalid }) => {
	if (invalid) {
		useWorkApps.mockReturnValue({
			apps: [{ role: "deck", manifest: { config: { version: 2 } } }],
			pending: false,
		});
	}
	useDeckCount.mockReturnValue({
		...emptyQueue,
		queuePending: true,
		queueFailed: !invalid,
	});
	client.setDefaultOptions({ queries: { enabled: false } });
	await render(<WorkPage search={workHomeSearch({})} navigate={() => {}} />);
	expect(host.querySelector('[data-testid="overview"]')).not.toBeNull();
});

it("shows the project name for Needs you rows outside the first 100 projects", async () => {
	const laterProjectId = "00000000-0000-4000-8000-000000000101";
	useDeckCount.mockReturnValue({
		...emptyQueue,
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
	listProjects.mockImplementation(async ({ ids }: { ids: string[] }) => ({
		data: ids.includes(project.id) ? [project] : [],
		pagination: { limit: 100, offset: 0, total: 1, hasMore: false },
	}));
	client.setQueryData(projectListQueryOptions(100).queryKey, {
		data: Array.from({ length: 100 }, (_, index) => ({
			...project,
			id: `project-${index + 1}`,
			key: `P${index + 1}`,
			name: `Project ${index + 1}`,
		})),
		pagination: { limit: 100, offset: 0, total: 101, hasMore: true },
	});
	await render(<NeedsYou />);
	await vi.waitFor(() => {
		const details = Array.from(
			host.querySelectorAll("tbody tr"),
			(row) => row.querySelector("td p")?.textContent,
		);
		expect(details).toEqual([project.name, project.name]);
	});
});

it("orders undated rows predictably ahead of the newest dated row", async () => {
	const approvals = [
		{ id: "c", description: "Missing C", createdAt: null },
		{ id: "a", description: "Invalid A", createdAt: "not a date" },
		{ id: "b", description: "Missing B", createdAt: null },
		{ id: "d", description: "Older", createdAt: "2026-12-12T12:00:00Z" },
		{ id: "e", description: "Newer", createdAt: "2026-12-13T12:00:00Z" },
	];
	useDeckCount.mockReturnValue({
		...emptyQueue,
		pendingRuntimeApprovals: [
			...approvals.map((row) => ({ ...row, review })),
			{
				id: "expired",
				description: "Expired",
				review: { ...review, timeout: { expired: true } },
			},
			{
				id: "notice",
				description: "Notice",
				review: { ...review, decisionMode: "no_action" },
			},
		],
	});
	await render(<NeedsYou />);
	expect(rowTitles()).toEqual([
		"Invalid A",
		"Missing B",
		"Missing C",
		"Newer",
		"Older",
	]);
});

it("keeps a deadline ahead of a newer request marked for later", async () => {
	const request = {
		kind: "question",
		metadata: {
			schema: "tedix.decision-capture.v1",
			host: "codex",
			triage: { urgency: "later" },
		},
	};
	useDeckCount.mockReturnValue({
		...emptyQueue,
		requests: [
			{
				request: {
					...request,
					id: "later",
					subject: "Review copy",
					requestedAt: "2026-12-13T12:00:00Z",
				},
			},
			{
				request: {
					...request,
					id: "due",
					subject: "Confirm print run",
					requestedAt: "2026-12-10T12:00:00Z",
					dueAt: new Date(Date.now() + 1800000).toISOString(),
				},
			},
		],
	});
	await render(<NeedsYou />);
	expect(rowTitles()).toEqual(["Confirm print run", "Review copy"]);
	expect(host.querySelector("tbody tr:last-child")?.textContent).toContain(
		"Can wait",
	);
});

it("links the Work held by each question and sorts by the number of items", async () => {
	useDeckCount.mockReturnValue({
		...emptyQueue,
		requests: [
			{
				request: {
					id: "newer",
					kind: "question",
					subject: "Newer question",
					metadata: {},
					requestedAt: "2026-12-13T12:00:00Z",
				},
				blockedWorkItems: [{ id: "first", title: "First Work" }],
			},
			{
				request: {
					id: "older",
					kind: "question",
					subject: "Older question",
					metadata: {},
					requestedAt: "2026-12-12T12:00:00Z",
				},
				blockedWorkItems: [
					{ id: "second", title: "Second Work" },
					{ id: "third", title: "Third Work" },
				],
			},
		],
	});
	await render(<NeedsYou />);
	expect(rowTitles()[0]).toBe("Older question");
	await chooseOption("Sort", "Most recent");
	expect(rowTitles()[0]).toBe("Newer question");
	await chooseOption("Sort", "Most Work blocked");
	expect(rowTitles()[0]).toBe("Older question");
	expect(
		Array.from(
			host.querySelectorAll('tbody tr:first-child a[href^="/work/items/"]'),
			(link) => [link.textContent, link.getAttribute("href")],
		),
	).toEqual([
		["Second Work", "/work/items/second"],
		["Third Work", "/work/items/third"],
	]);
});

it("opens History from the Approvals picker and restores it from Work search", async () => {
	const navigate = vi.fn();
	const search = { tab: "needs-you", type: "approvals" } as const;
	await render(<NeedsYou search={search} navigate={navigate} />);
	await chooseOption("Approvals view", "History");
	const history = { ...search, approvals: "history" };
	expect(navigate).toHaveBeenCalledWith(history);

	await render(
		<NeedsYou search={workHomeSearch(history)} navigate={navigate} />,
	);
	await vi.waitFor(() =>
		expect(
			host.querySelector('[data-testid="approvals-page"]')?.textContent,
		).toBe("history"),
	);
});

it("counts one project's work above the tabs and says when it cannot", async () => {
	const project = "00000000-0000-4000-8000-000000000101";
	const task = (id: string, fields: object = {}) => ({
		id,
		title: id,
		disposition: "accepted",
		priority: "normal",
		parentId: null,
		projectId: project,
		objectiveId: null,
		executor: "t3",
		attemptState: null,
		lastEventAt: null,
		signals: [],
		...fields,
	});
	const question = (id: string, projectId: string | null) => ({
		request: { id, kind: "question", subject: id, metadata: {}, projectId },
	});
	useDeckCount.mockReturnValue({
		...emptyQueue,
		requests: [
			question("Ours", project),
			question("Other", null),
			{
				...question("Holds our task", null),
				blockedWorkItems: [{ id: "quiet", title: "quiet" }],
			},
		],
		pendingRuntimeApprovals: [{ id: "a", description: "No project", review }],
	});
	client.setDefaultOptions({ queries: { enabled: false } });
	client.setQueryData(
		workMapQueryOptions(12, { projectId: project }).queryKey,
		{
			organizationId: "test-org",
			truncated: true,
			items: [
				task("active", { attemptState: "running" }),
				task("future"),
				task("paused"),
				task("quiet", {
					signals: [
						{
							kind: "stalled",
							reason: "Owner paused the task.",
							since: null,
							actor: { type: "unassigned" },
						},
					],
				}),
				task("question", {
					signals: [
						{
							kind: "waiting_on_person",
							reason: "Which date?",
							since: null,
							actor: { type: "user", id: "viewer" },
						},
					],
				}),
				task("another hold", {
					signals: [
						{
							kind: "held",
							reason: "Waiting for access.",
							since: null,
							actor: { type: "unassigned" },
						},
					],
				}),
			],
		} as never,
	);
	client.setQueryData(
		workItemsReadinessQueryOptions(["another hold", "future", "paused"])
			.queryKey,
		{
			data: [
				["future", "Waits for its start date, 2099-12-01T09:00:00.000Z."],
				[
					"paused",
					"Waiting until 2099-12-01T09:00:00.000Z. The provider limit resets then.",
				],
			].map(([id, detail]) => ({
				workItem: { id },
				readiness: {
					state: "not_before",
					ready: false,
					reasons: [{ code: "not_before", detail }],
				},
			})),
		} as never,
	);
	// Running is counted from the live runs, not from the newest tasks above.
	client.setQueryData(runningWorkQueryOptions(project).queryKey, {
		data: [
			{
				workItem: { id: "active", title: "active" },
				attempt: { startedAt: "2026-12-12T12:00:00Z" },
			},
		],
		nextCursor: null,
		hasMore: true,
	} as never);
	const search = workHomeSearch({ tab: "in-progress", show: "stuck", project });
	const counts = () =>
		Array.from(
			host.querySelectorAll('[aria-label="Right now"] .grid-cols-3 a'),
			(link) => link.textContent,
		);
	// Without the reader's identity, their own question would count as stuck.
	await render(<WorkPage search={search} navigate={() => {}} />);
	expect(counts()[1]).toContain("Loading");

	client.setQueryData(userProfileQueryOptions().queryKey, {
		id: "viewer",
	} as never);
	await render(
		<WorkPage search={{ tab: "overview", project }} navigate={() => {}} />,
	);
	expect(host.textContent).toContain("Accepted6+");
	expect(counts()).toEqual([
		expect.stringContaining("Running1+"),
		expect.stringContaining("Stuck2+"),
		expect.stringContaining("Needs you2+"),
	]);
	expect(host.textContent).toContain("Only the newest tasks are counted");
	expect(host.textContent).toContain("6+ accepted tasks");
	expect(host.textContent).toContain("Not started 2+ (1+ scheduled)");
	await render(<WorkPage search={search} navigate={() => {}} />);
	expect(rowTitles()).toEqual(["quiet", "another hold"]);
	await render(
		<WorkPage search={{ ...search, q: "owner paused" }} navigate={() => {}} />,
	);
	expect(rowTitles()).toEqual(["quiet"]);
	await render(
		<WorkPage search={{ ...search, q: "another" }} navigate={() => {}} />,
	);
	expect(rowTitles()).toEqual(["another hold"]);
	await render(<WorkPage search={search} navigate={() => {}} />);
	expect(rowTitles()).toEqual(["quiet", "another hold"]);
});

it("names all three same-title blockers in their Overview and Stuck links", async () => {
	client.setDefaultOptions({ queries: { enabled: false } });
	const items = ["aaaaaaaa-1", "bbbbbbbb-2", "cccccccc-3"].map((id, i) => ({
		id,
		title: "Check stock",
		projectId: i < 2 ? "north" : "south",
		disposition: "accepted",
		signals: [
			{
				kind: "stalled",
				reason: "No update.",
				since: null,
				actor: { type: "unassigned" },
			},
		],
	}));
	client.setQueryData(workMapQueryOptions(12).queryKey, {
		items,
		projects: [
			{ id: "north", name: "North" },
			{ id: "south", name: "South" },
		],
	} as never);
	client.setQueryData(runningWorkQueryOptions().queryKey, {
		data: [],
		hasMore: false,
	} as never);
	client.setQueryData(userProfileQueryOptions().queryKey, {
		id: "viewer",
	} as never);
	for (const tab of ["overview", "in-progress"] as const) {
		await render(
			<WorkPage search={{ tab, show: "stuck" }} navigate={() => {}} />,
		);
		expect(
			items.map(
				({ id }) =>
					host.querySelector(`a[href="/work/items/${id}"]`)?.textContent,
			),
		).toEqual([
			"Check stock · North · #aaaaaaaa",
			"Check stock · North · #bbbbbbbb",
			"Check stock · South",
		]);
	}
});
