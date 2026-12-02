import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import type { Project } from "@tedix/api-contract/contracts/projects";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WorkspaceWorkPanel } from "./workspace-work-panel";
import {
	projectListQueryOptions,
	projectActiveAttemptsQueryOptions,
	workCaseListQueryOptions,
	workspaceWorkItemsQueryOptions,
	workspaceWorkProjectsQueryOptions,
} from "@/lib/os-query-options";

const mocks = vi.hoisted(() => ({
	listProjects: vi.fn(),
	getProject: vi.fn(),
	listLinks: vi.fn(),
	listItems: vi.fn(),
	attachProject: vi.fn(),
	removeProject: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		projects: { list: mocks.listProjects, get: mocks.getProject },
		workItems: {
			list: mocks.listItems,
			listCases: vi.fn(),
			listAttemptProjection: vi.fn(),
		},
		osWorkspaces: {
			work: {
				listProjects: mocks.listLinks,
				attachProject: mocks.attachProject,
				removeProject: mocks.removeProject,
			},
		},
	},
}));

const baseItem: WorkItem = {
	id: "item",
	orgId: "22222222-2222-4222-8222-222222222222",
	title: "Verify the customer export",
	description: null,
	disposition: "accepted",
	workKind: "operations",
	riskLevel: "high",
	reviewPolicy: "approval",
	handedInAt: null,
	handedInAttemptId: null,
	reviewOfWorkItemId: null,
	reviewWorkItemId: null,
	reviewDueAt: null,
	reviewRound: 0,
	acceptanceContract: {
		version: 1,
		doneLooksLike: "Final provider state is verified",
	},
	requiredCapabilities: [],
	requiredAuthorities: [],
	priority: "high",
	objectiveId: null,
	workClass: "objective",
	purposeExceptionExpiresAt: null,
	projectId: null,
	parentWorkItemId: null,
	executorType: null,
	executorId: null,
	dispatchState: null,
	delegationDepth: null,
	maxAttempts: null,
	rootWorkItemId: null,
	rootGoal: null,
	budgetShareMicros: null,
	sourceSessionKey: null,
	sourceIntentId: null,
	accountableOwnerType: "user",
	accountableOwnerId: "owner-1",
	stewardType: "tedi",
	stewardId: "operator-1",
	reviewerType: "user",
	reviewerId: "reviewer-1",
	dueDate: null,
	deadline: null,
	startAt: null,
	durationDays: null,
	provenance: {},
	metadata: {},
	admissionSpecRevision: "fixture-revision-1",
	createdAt: "2026-08-20T00:00:00.000Z",
	updatedAt: null,
	acceptedAt: "2026-08-20T00:01:00.000Z",
	completedAt: null,
	cancelledAt: null,
	landedAt: null,
	version: 1,
};
const baseProject: Project = {
	id: "33333333-3333-4333-8333-333333333333",
	orgId: "22222222-2222-4222-8222-222222222222",
	key: "QUIET-OS",
	name: "Quiet command center",
	description: null,
	status: "active",
	leadTediId: null,
	ownerUserId: "owner-1",
	objectiveId: null,
	targetDate: "2026-09-01",
	metadata: null,
	createdAt: "2026-08-20T00:00:00.000Z",
	updatedAt: null,
	archivedAt: null,
	archivedFromStatus: null,
};
const linkFields = {
	organizationId: "org",
	workspaceId: "workspace",
	status: "active" as const,
	createdByKind: "user" as const,
	createdById: "owner",
	createdAt: "2026-09-21T00:00:00Z",
	updatedAt: "2026-09-21T00:00:00Z",
	removedAt: null,
};
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.resetAllMocks();
	vi.restoreAllMocks();
});
const TIMELINE_NOW = "2026-12-01T14:00:00.000Z";
const TIMELINE_CUTOFF = "2026-11-01T00:00:00.000Z";
async function renderPanel(
	terminal = false,
	scheduled = false,
	setup?: (queryClient: QueryClient) => void,
) {
	vi.spyOn(Date, "now").mockReturnValue(Date.parse(TIMELINE_NOW));
	const queryClient = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	queryClient.setQueryData(
		workspaceWorkProjectsQueryOptions("workspace").queryKey,
		{
			truncated: false,
			items: [
				{ ...linkFields, id: "link-a", projectId: "finance" },
				{ ...linkFields, id: "link-b", projectId: "operations" },
			],
		},
	);
	queryClient.setQueryData(projectListQueryOptions(100).queryKey, {
		data: [
			{ ...baseProject, id: "finance", name: "Finance", key: "FIN" },
			{ ...baseProject, id: "operations", name: "Operations", key: "OPS" },
			{ ...baseProject, id: "unlinked", name: "Other project", key: "OTHER" },
		],
		pagination: { total: 3, limit: 100, offset: 0, hasMore: false },
	});
	for (const id of ["finance", "operations"]) {
		const page = {
			data: [
				{
					...baseItem,
					id: `${id}-item`,
					title: `${id} task`,
					projectId: id,
					disposition: terminal
						? ("completed" as const)
						: ("proposed" as const),
					completedAt: terminal ? "2026-11-25T00:00:00.000Z" : null,
					priority: "high" as const,
					startAt: scheduled ? "2026-10-24T00:00:00.000Z" : null,
					durationDays: scheduled ? 3 : null,
					latestAttempt: null,
					version: 1,
				},
			],
			pagination: { total: 1, limit: 100, offset: 0, hasMore: false },
		};
		for (const cutoff of [undefined, TIMELINE_CUTOFF]) {
			queryClient.setQueryData(
				workspaceWorkItemsQueryOptions(id, 0, cutoff).queryKey,
				page,
			);
		}
		queryClient.setQueryData(
			workCaseListQueryOptions({ projectId: id, limit: 50 }).queryKey,
			{
				data: [
					{
						id: `${id}-epic`,
						title: `${id} launch`,
						stage: id === "finance" ? "executing" : "closed",
						targetResolutionAt: "2026-11-30T00:00:00.000Z",
					},
					{
						id: `${id}-undated`,
						title: `${id} undated`,
						stage: "planning",
						targetResolutionAt: null,
					},
				] as never,
				nextCursor: null,
			},
		);
		queryClient.setQueryData(projectActiveAttemptsQueryOptions(id).queryKey, {
			data: [],
			nextCursor: null,
			hasMore: false,
		});
	}
	setup?.(queryClient);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	cleanups.push(() => {
		act(() => root.unmount());
		host.remove();
		queryClient.clear();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={queryClient}>
				<WorkspaceWorkPanel workspaceId="workspace" />
			</QueryClientProvider>,
		),
	);
	return host;
}
const button = (text: string) =>
	Array.from(document.querySelectorAll("button")).find(
		(element) => element.textContent === text,
	)!;

async function enterSearch(value: string, label = "Search projects") {
	await act(async () => {
		const input = document.querySelector<HTMLInputElement>(
			`[aria-label="${label}"]`,
		)!;
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("Workspace work", () => {
	it("loads the remaining project pages and renders their items in List and Board", async () => {
		const items = Array.from({ length: 151 }, (_, index) => ({
			...baseItem,
			id: `finance-${index}`,
			title: `Finance task ${index}`,
			projectId: "finance",
			latestAttempt: null,
		}));
		const page = (offset: number) => ({
			data: items.slice(offset, offset + 100),
			pagination: {
				total: items.length,
				limit: 100,
				offset,
				hasMore: offset + 100 < items.length,
			},
		});
		mocks.listItems.mockImplementation(({ offset }) =>
			Promise.resolve(page(offset)),
		);
		const host = await renderPanel(false, false, (client) => {
			client.setQueryData(
				workspaceWorkItemsQueryOptions("finance").queryKey,
				page(0),
			);
		});
		const itemLinks = () =>
			host.querySelectorAll('a[href^="/work/items/finance-"]');
		await act(async () => {
			await vi.waitFor(() => expect(itemLinks()).toHaveLength(151));
		});
		expect(mocks.listItems).toHaveBeenCalledWith(
			{
				projectId: "finance",
				offset: 100,
				limit: 100,
				includeRelationships: true,
			},
			expect.anything(),
		);
		await act(async () => button("Board").click());
		expect(itemLinks()).toHaveLength(151);
	});

	it("restores work from the filtered empty state", async () => {
		const host = await renderPanel();
		await enterSearch("unmatched", "Search work");
		expect(host.textContent).toContain("No work matches these filters.");
		await act(async () => button("Clear filters").click());
		expect(host.textContent).toContain("finance task");
		expect(host.textContent).toContain("operations task");
	});

	it("searches the whole organization and pages matches beyond the first 100", async () => {
		const data = Array.from({ length: 101 }, (_, index) => ({
			...baseProject,
			id: `project-${index}`,
			name: index === 100 ? "Work and runners" : `Project ${index}`,
			key: `PROJECT-${index}`,
		}));
		mocks.listProjects.mockImplementation(
			({ search = "", offset = 0, limit }) => {
				const matches = data.filter((project) =>
					`${project.name} ${project.key}`
						.toLowerCase()
						.includes(search.toLowerCase()),
				);
				return Promise.resolve({
					data: matches.slice(offset, offset + limit),
					pagination: {
						total: matches.length,
						limit,
						offset,
						hasMore: offset + limit < matches.length,
					},
				});
			},
		);
		await renderPanel(false, false, (client) => {
			client.setQueryData(projectListQueryOptions(100).queryKey, {
				data: data.slice(0, 100),
				pagination: { total: 101, limit: 100, offset: 0, hasMore: true },
			});
			mocks.getProject.mockImplementation(({ id }) => ({
				...baseProject,
				id,
				name: id === "finance" ? "Finance" : "Operations",
			}));
		});
		await act(async () => button("Manage projects").click());
		expect(
			document.querySelector('[aria-label="Link Work and runners"]'),
		).toBeNull();
		await act(async () => button("Next projects").click());
		await act(async () => {
			await vi.waitFor(() =>
				expect(
					document.querySelector('[aria-label="Link Work and runners"]'),
				).not.toBeNull(),
			);
		});
		expect(mocks.listProjects).toHaveBeenCalledWith(
			{ limit: 100, offset: 100 },
			expect.anything(),
		);
		await enterSearch("  Work and runners  ");
		await act(async () => {
			await vi.waitFor(() => {
				expect(mocks.listProjects).toHaveBeenCalledWith(
					{ limit: 100, search: "Work and runners" },
					expect.anything(),
				);
				expect(
					document.querySelector('[aria-label="Link Work and runners"]'),
				).not.toBeNull();
			});
		});
		expect(document.querySelector('[aria-label="Remove Finance"]')).toBeNull();
		await enterSearch("PROJECT-100");
		await act(async () => {
			await vi.waitFor(() => {
				expect(mocks.listProjects).toHaveBeenCalledWith(
					{ limit: 100, search: "PROJECT-100" },
					expect.anything(),
				);
				expect(
					document.querySelector('[aria-label="Link Work and runners"]'),
				).not.toBeNull();
			});
		});
	});

	it("updates the row and Work pane from successful mutations before refetch finishes", async () => {
		let resolveLinks!: (result: unknown) => void;
		mocks.listLinks.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveLinks = resolve;
				}),
		);
		const financeLink = { ...linkFields, id: "link-a", projectId: "finance" };
		const operationsLink = {
			...linkFields,
			id: "link-b",
			projectId: "operations",
		};
		mocks.removeProject.mockResolvedValue({
			link: {
				...financeLink,
				status: "removed",
				removedAt: "2026-09-22T00:00:00Z",
			},
		});
		const attachedLink = { ...financeLink, updatedAt: "2026-09-23T00:00:00Z" };
		mocks.attachProject.mockResolvedValue({ link: attachedLink });
		const host = await renderPanel();
		await act(async () => button("Manage projects").click());
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[aria-label="Remove Finance"]')!
				.click(),
		);
		await act(async () => button("Remove from workspace").click());
		await act(async () => {
			await vi.waitFor(() => {
				expect(
					document.querySelector('[aria-label="Link Finance"]'),
				).not.toBeNull();
				expect(host.textContent).not.toContain("finance task");
			});
		});
		expect(host.textContent).toContain("operations task");
		await act(async () => {
			resolveLinks({ items: [operationsLink], truncated: false });
		});
		await act(async () => {
			await vi.waitFor(() =>
				expect(
					document.querySelector<HTMLButtonElement>(
						'[aria-label="Link Finance"]',
					)!.disabled,
				).toBe(false),
			);
		});
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[aria-label="Link Finance"]')!
				.click(),
		);
		await act(async () => {
			await vi.waitFor(() => {
				expect(
					document.querySelector('[aria-label="Remove Finance"]'),
				).not.toBeNull();
				expect(host.textContent).toContain("finance task");
			});
		});
		await act(async () => {
			resolveLinks({ items: [operationsLink, attachedLink], truncated: false });
		});
		await act(async () => {
			await vi.waitFor(() =>
				expect(
					document.querySelector<HTMLButtonElement>(
						'[aria-label="Remove Finance"]',
					)!.disabled,
				).toBe(false),
			);
		});
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[aria-label="Remove Finance"]')!
				.click(),
		);
		await act(async () => button("Remove from workspace").click());
		expect(mocks.removeProject).toHaveBeenLastCalledWith({
			workspaceId: "workspace",
			projectId: "finance",
			expectedUpdatedAt: attachedLink.updatedAt,
		});
	});

	it("keeps the row and Work pane unchanged when removing a project fails", async () => {
		mocks.removeProject.mockRejectedValue(new Error("Link changed; try again"));
		mocks.listLinks.mockImplementation(() => new Promise(() => {}));
		const host = await renderPanel();
		await act(async () => button("Manage projects").click());
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[aria-label="Remove Finance"]')!
				.click(),
		);
		await act(async () => button("Remove from workspace").click());
		await act(async () => {
			await vi.waitFor(() =>
				expect(
					document.querySelector('[role="alertdialog"]')?.textContent,
				).toContain("Link changed; try again"),
			);
		});
		expect(
			document.querySelector('[aria-label="Remove Finance"]'),
		).not.toBeNull();
		expect(host.textContent).toContain("finance task");
	});

	it("combines linked projects and keeps project setup out of the default work surface", async () => {
		const host = await renderPanel();
		expect(host.textContent).toContain("finance task");
		expect(host.textContent).toContain("operations task");
		expect(host.querySelectorAll('[aria-label="Proposed"] li')).toHaveLength(2);
		expect(host.textContent).not.toContain("Other project");
		await act(async () => button("Manage projects").click());
		expect(
			document.querySelector('[aria-label="Search projects"]'),
		).not.toBeNull();
		expect(
			document.querySelector('[aria-label="Link Other project"]'),
		).not.toBeNull();
		expect(
			document.querySelector('[aria-label="Remove Finance"]'),
		).not.toBeNull();
	});

	it("asks before removing a linked project and says what it hides", async () => {
		await renderPanel();
		await act(async () => button("Manage projects").click());
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[aria-label="Remove Finance"]')!
				.click(),
		);
		const dialog = document.querySelector('[role="alertdialog"]');
		expect(dialog?.textContent).toContain(
			"Remove Finance from this workspace?",
		);
		expect(dialog?.textContent).toContain(
			"1 Work item will stop showing in this workspace",
		);
		expect(dialog?.textContent).toContain("Remove from workspace");
		await act(async () => button("Keep linked").click());
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(
			document.querySelector('[aria-label="Remove Finance"]'),
		).not.toBeNull();
	});

	it("switches between board and timeline without hiding unscheduled work", async () => {
		const host = await renderPanel();
		await act(async () => button("Board").click());
		expect(button("Show empty groups")).toBeTruthy();
		expect(host.querySelector('[aria-label="Accepted"]')).toBeNull();
		await act(async () => button("Show empty groups").click());
		expect(host.querySelector('[aria-label="Accepted"]')).not.toBeNull();
		await act(async () => button("Timeline").click());
		const timeline = host.querySelector('[aria-label="Work timeline"]')!;
		expect(timeline.textContent).toContain("finance task");
		expect(timeline.textContent).toContain("operations task");
		expect(timeline.textContent).toContain("Actual · Aug 20 to today");
		expect(
			host.querySelector('[aria-label="Schedule finance task"]'),
		).not.toBeNull();
		// Open epics with a target date are the timeline's dated checkpoints.
		const epics = host.querySelector("[data-timeline-epics]")!;
		expect(epics.children).toHaveLength(1);
		expect(epics.textContent).toContain("finance launch");
		expect(host.textContent).not.toMatch(/sprint|milestone/i);
	});

	it("plots an undated completion and a target-only plan from the next project page", async () => {
		const host = await renderPanel(false, false, (queryClient) => {
			const query = workspaceWorkItemsQueryOptions(
				"finance",
				0,
				TIMELINE_CUTOFF,
			);
			queryClient.setQueryData(
				query.queryKey,
				(page) =>
					page && {
						...page,
						pagination: { ...page.pagination, total: 102, hasMore: true },
					},
			);
		});
		mocks.listItems.mockResolvedValue({
			data: [
				{
					...baseItem,
					id: "completed-on-page-two",
					title: "Undated database change",
					projectId: "finance",
					disposition: "completed",
					acceptedAt: null,
					createdAt: "2026-11-10T09:00:00.000Z",
					firstAttemptStartedAt: "2026-11-12T10:00:00.000Z",
					landedAt: "2026-11-20T12:00:00.000Z",
					latestAttempt: null,
				},
				{
					...baseItem,
					id: "planned-on-page-two",
					title: "Target date only",
					projectId: "finance",
					dueDate: "2026-12-06T00:00:00.000Z",
					latestAttempt: null,
				},
			],
			pagination: { total: 102, limit: 100, offset: 100, hasMore: false },
		});
		await act(async () => button("Timeline").click());
		await vi.waitFor(() => {
			const timeline = host.querySelector('[aria-label="Work timeline"]');
			expect(timeline?.textContent).toContain("Undated database change");
			expect(timeline?.textContent).toContain(
				"Actual · Nov 10 to Nov 20 · Started Nov 12",
			);
			expect(timeline?.textContent).toContain("Target date only");
			expect(timeline?.textContent).toContain("Planned · Dec 6 · 1 day");
		});
		expect(mocks.listItems).toHaveBeenCalledWith(
			{
				projectId: "finance",
				offset: 100,
				limit: 100,
				includeRelationships: true,
				openOrFinishedSince: TIMELINE_CUTOFF,
			},
			expect.anything(),
		);
	});

	it("keeps terminal work dates read-only across views", async () => {
		const host = await renderPanel(true);
		expect(
			host.querySelector('[aria-label="Schedule finance task"]'),
		).toBeNull();
		await act(async () => button("Board").click());
		expect(
			host.querySelector('[aria-label="Schedule finance task"]'),
		).toBeNull();
		await act(async () => button("Timeline").click());
		expect(
			host.querySelector('[aria-label="Schedule finance task"]'),
		).toBeNull();
	});

	it("shows scheduled dates and duration without relying on a bar tooltip", async () => {
		const host = await renderPanel(false, true);
		await act(async () => button("Timeline").click());
		expect(host.textContent).toContain("Oct 24 · 3 days");
		const schedule = host.querySelector<HTMLButtonElement>(
			'[aria-label="Schedule finance task"]',
		)!;
		await act(async () => schedule.click());
		expect(
			document.querySelector('button[aria-label="Start date"]')?.textContent,
		).toContain("Oct 24, 2026");
	});

	it("offers a date editor directly from unscheduled work", async () => {
		await renderPanel();
		const schedule = document.querySelector<HTMLButtonElement>(
			'[aria-label="Schedule finance task"]',
		)!;
		await act(async () => schedule.click());
		expect(
			document.querySelector('button[aria-label="Start date"]')?.textContent,
		).toContain("Choose a date");
		expect(
			document.querySelector('input[type="number"]')?.getAttribute("min"),
		).toBe("1");
		expect(button("Save dates")).toBeTruthy();
	});
});
