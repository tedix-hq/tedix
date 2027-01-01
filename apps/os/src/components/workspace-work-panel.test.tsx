import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	DEFAULT_OS_USER_PREFERENCES,
	OsUserPreferencesSchema,
	type OsUserPreferences,
} from "@tedix/api-contract/schemas/user-settings";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkspaceWorkBulkDialog } from "./workspace-work-bulk-dialog";
import { WorkspaceWorkPanel } from "./workspace-work-panel";
import { useWorkspaceWorkProjects } from "./workspace-work-projects";
import { ScheduleDialog } from "./workspace-work-schedule-dialog";
import { setOsFormattingPreferences } from "@/lib/format";

const {
	createWork,
	attachProject,
	listAttemptProjection,
	listWork,
	updateSpecification,
	listLinks,
	listProjects,
	getProject,
	listCases,
	getWork,
	attachGroup,
	detachGroup,
	getPreferences,
	updatePreferences,
} = vi.hoisted(() => ({
	createWork: vi.fn(),
	attachProject: vi.fn(),
	listWork: vi.fn(
		async (_input: {
			projectId?: string;
			workspaceId?: string;
			openOnly?: boolean;
			offset: number;
		}): Promise<{ data: unknown[]; pagination: { total: number } }> => ({
			data: [],
			pagination: { total: 0 },
		}),
	),
	listAttemptProjection: vi.fn(),
	updateSpecification: vi.fn(),
	listLinks: vi.fn(async () => ({
		items: [{ projectId: "failed" }, { projectId: "truncated" }],
	})),
	listProjects: vi.fn(async () => ({
		data: [
			{ id: "failed", name: "First project" },
			{ id: "truncated", name: "Second project" },
		],
		pagination: { hasMore: false },
	})),
	listCases: vi.fn(async () => ({
		data: [] as { id: string; title: string }[],
		nextCursor: null,
	})),
	getWork: vi.fn(),
	attachGroup: vi.fn(),
	detachGroup: vi.fn(),
	getProject: vi.fn(async ({ id }: { id: string }) => ({ id, name: id })),
	getPreferences: vi.fn(),
	updatePreferences: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			work: {
				listProjects: listLinks,
				attachProject,
			},
		},
		userSettings: {
			getPreferences,
			updatePreferences,
			getContext: async () => ({
				authority: { role: "owner", permissions: ["tedis:update"] },
			}),
		},
		projects: {
			list: listProjects,
			get: getProject,
		},
		members: {
			listMembers: async () => ({ data: [], pagination: { hasMore: false } }),
		},
		workItems: {
			create: createWork,
			list: listWork,
			listCases,
			listTaskTedis: async () => ({ data: [], defaultTediId: null }),
			getById: getWork,
			attachCaseWorkItem: attachGroup,
			detachCaseWorkItem: detachGroup,
			listAttemptProjection,
			updateSpecification,
		},
	},
}));

vi.mock("./work-operations-hooks", () => ({
	useWorkPrincipalNames: () =>
		new Map([
			["user:ada", "Ada"],
			["user:lee", "Lee"],
		]),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("adds the first task to the workspace with Inbox available in the picker", async () => {
	listLinks.mockResolvedValueOnce({ items: [] });
	listProjects.mockResolvedValue({
		data: [{ id: "inbox", name: "Inbox" }],
		pagination: { hasMore: false },
	});
	const task = {
		id: "first",
		title: "First task",
		projectId: null,
		disposition: "proposed",
		priority: "normal",
	};
	createWork.mockResolvedValue(task);
	const originalList = listWork.getMockImplementation()!;
	listWork.mockImplementation(async ({ workspaceId, openOnly }) => {
		const data =
			workspaceId === "workspace-1" && openOnly && createWork.mock.calls.length
				? [task]
				: [];
		return { data, pagination: { total: data.length } };
	});
	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(node) => node.textContent?.trim() === label,
		);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceWorkPanel workspaceId="workspace-1" />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(button("New task")).toBeTruthy();
		});
		await import("./new-task-dialog");
		await act(async () => button("New task")!.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(
				document.querySelector('[aria-label="Project"]')?.textContent,
			).toBe("This workspace");
		});
		await act(async () => {
			const input = document.querySelector<HTMLInputElement>(
				'[role="dialog"] input',
			)!;
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, task.title);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Create task")!.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(
				host.querySelector('a[href="/work/items/first"]')?.textContent,
			).toBe(task.title);
		});
		expect(createWork).toHaveBeenCalledExactlyOnceWith({
			title: task.title,
			workspaceId: "workspace-1",
			idempotencyKey: expect.any(String),
		});
		expect(attachProject).not.toHaveBeenCalled();
		expect(
			listWork.mock.calls.some(([input]) => input.projectId === "inbox"),
		).toBe(false);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		createWork.mockReset();
		listWork.mockClear().mockImplementation(originalList);
		listProjects.mockReset();
	}
});

it("sorts a 15-task project, isolates two dependency links and reopens an owner board in the same scope", async () => {
	const plan = Array.from({ length: 15 }, (_, index) => ({
		id: `task-${index}`,
		title: `Task ${index}`,
		disposition: index === 4 ? "accepted" : "proposed",
		priority: index === 4 ? "urgent" : "normal",
		deadline: index === 4 ? "2099-02-01T00:00:00Z" : null,
		dueDate: index === 9 ? "2020-01-10" : null,
		accountableOwnerType: index === 9 ? null : "user",
		accountableOwnerId: index === 9 ? null : index % 2 ? "lee" : "ada",
		projectId: "failed",
		blockers:
			index === 4 || index === 9
				? [{ id: `task-${index - 1}`, title: `Task ${index - 1}` }]
				: [],
	}));
	listAttemptProjection.mockResolvedValue({ data: [], hasMore: false });
	listWork.mockImplementation(async ({ projectId, openOnly }) => {
		const data =
			!openOnly || !projectId
				? []
				: projectId === "failed"
					? plan
					: [
							{
								...plan[0],
								id: "other",
								projectId,
								title: "Another project’s task",
							},
						];
		return { data, pagination: { total: data.length } };
	});
	let preferences: OsUserPreferences = DEFAULT_OS_USER_PREFERENCES;
	let revision = 0;
	const preferenceState = () => ({ preferences, revision });
	getPreferences.mockImplementation(async () => preferenceState());
	updatePreferences.mockImplementation(async ({ preferences: next }) => {
		preferences = OsUserPreferencesSchema.parse(next);
		revision += 1;
		return preferenceState();
	});
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const render = (workspaceId: string) =>
		act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceWorkPanel
						key={workspaceId}
						workspaceId={workspaceId}
						workspaceName="Launch"
					/>
				</QueryClientProvider>,
			),
		);
	const button = (text: string) =>
		[...document.querySelectorAll("button")].find(
			(node) => node.textContent?.trim() === text,
		);
	const click = async (element: HTMLElement | undefined | null) => {
		expect(element).toBeTruthy();
		await act(async () => element?.click());
	};
	const choose = async (control: string, label: string) => {
		await click(host.querySelector(`[aria-label="${control}"]`));
		const option = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find((node) => node.textContent?.trim() === label);
		await click(option);
	};
	const tasks = () =>
		[
			...host.querySelectorAll(
				'a[href^="/work/items/"][data-link-role="record"]',
			),
		].map((node) => node.textContent);
	const waitForTasks = (count: number) =>
		vi.waitFor(async () => {
			await act(async () => {});
			expect(tasks()).toHaveLength(count);
		});

	try {
		await render("workspace-1");
		await waitForTasks(16);
		await choose("Work project", "First project");
		await waitForTasks(15);
		expect(host.textContent).toContain("Work in Launch");
		await choose("Work sort", "Highest priority first");
		expect(tasks()[0]).toBe("Task 4");
		await choose("Work sort", "Earliest due date first");
		expect(tasks().slice(0, 2)).toEqual(["Task 9", "Task 4"]);
		await click(button("Board"));
		await choose("Board grouping", "Group by owner");
		const hiddenTask = host.querySelector<HTMLElement>(
			'[aria-label="Select Task 0"]',
		);
		await click(hiddenTask);
		expect(hiddenTask?.getAttribute("aria-checked")).toBe("true");
		await click(button("Blocked by tasks"));
		expect(tasks()).toEqual(["Task 4", "Task 9"]);
		expect(
			host.querySelector('section[aria-label="Ada"]')?.textContent,
		).toContain("Blocked by Task 3");
		expect(
			host.querySelector('section[aria-label="Unassigned"]')?.textContent,
		).toContain("Blocked by Task 8");
		await click(button("Overdue"));
		expect(tasks()).toEqual(["Task 9"]);
		await click(button("Overdue"));
		expect(tasks()).toEqual(["Task 4", "Task 9"]);
		await click(button("Blocked by tasks"));
		expect(
			host
				.querySelector('[aria-label="Select Task 0"]')
				?.getAttribute("aria-checked"),
		).toBe("false");
		await click(button("Blocked by tasks"));
		await click(button("Views"));
		const input = document.querySelector<HTMLInputElement>(
			'[role="dialog"] input',
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, "Blocked plan");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await click(button("Save current view"));
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(preferences.workViews?.[0]?.search).toMatchObject({
				workspaceId: "workspace-1",
				project: "failed",
				sort: "deadline",
				grouping: "owner",
				blocked: "true",
			});
		});

		await render("workspace-2");
		await waitForTasks(16);
		await click(button("Views"));
		expect(button("Blocked plan")).toBeUndefined();
		await act(async () => root.render(null));
		client.clear();
		await render("workspace-1");
		await waitForTasks(16);
		await click(button("Views"));
		await vi.waitFor(() => expect(button("Blocked plan")).toBeTruthy());
		await click(button("Blocked plan"));
		await waitForTasks(2);
		expect(host.querySelector('[aria-label="Work project"]')?.textContent).toBe(
			"First project",
		);
		expect(host.querySelector('[aria-label="Work sort"]')?.textContent).toBe(
			"Earliest due date first",
		);
		expect(
			host.querySelector('section[aria-label="Unassigned"]')?.textContent,
		).toContain("Task 9");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		listWork.mockReset();
		getPreferences.mockReset();
		updatePreferences.mockReset();
	}
});

it("waits for the first project page and caps detail reads for 150 off-page links", async () => {
	const projectPage =
		Promise.withResolvers<Awaited<ReturnType<typeof listProjects>>>();
	const offPageLinks = Array.from({ length: 150 }, (_, index) => ({
		projectId: `off-page-${index}`,
	}));
	listLinks.mockResolvedValueOnce({
		items: [{ projectId: "on-page" }, ...offPageLinks],
	});
	listProjects.mockReturnValueOnce(projectPage.promise);
	getProject.mockClear();
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);

	function ProjectLabels() {
		const { linked, projectName } = useWorkspaceWorkProjects("workspace-1");
		return (
			<div data-link-count={linked.length}>
				{projectName("on-page")} / {projectName("off-page-0")} /{" "}
				{projectName("off-page-149")}
			</div>
		);
	}

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ProjectLabels />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.firstElementChild?.getAttribute("data-link-count")).toBe(
				"151",
			);
		});
		expect(getProject).not.toHaveBeenCalled();

		await act(async () =>
			projectPage.resolve({
				data: [{ id: "on-page", name: "Listed project" }],
				pagination: { hasMore: true },
			}),
		);
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toBe(
				"Listed project / off-page-0 / Linked project",
			);
		});
		expect(getProject).toHaveBeenCalledTimes(20);
		expect(getProject.mock.calls.map(([input]) => input.id)).not.toContain(
			"on-page",
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it("retries only failed attempt reads and keeps Retry disabled until they finish", async () => {
	const retryResponse = Promise.withResolvers<{ data: []; hasMore: false }>();
	listAttemptProjection.mockImplementation(({ projectId }) =>
		projectId === "truncated"
			? Promise.resolve({ data: [], hasMore: true })
			: Promise.reject(new Error("Attempts unavailable")),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const retryButton = () =>
		[...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceWorkPanel workspaceId="workspace-1" />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(retryButton()?.disabled).toBe(false);
		});

		listAttemptProjection.mockClear();
		listAttemptProjection.mockReturnValueOnce(retryResponse.promise);
		await act(async () => retryButton()!.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(retryButton()?.disabled).toBe(true);
		});
		expect(
			listAttemptProjection.mock.calls.map(([input]) => input.projectId),
		).toEqual(["failed"]);

		await act(async () => retryResponse.resolve({ data: [], hasMore: false }));
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(retryButton()).toBeUndefined();
		});
		expect(host.textContent).toContain("Some live progress is unavailable");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("keeps the project ID out of Manage projects when its details cannot load", async () => {
	const projectId = "6cd704a9-b40d-4c31-ad1b-1638738aa007";
	listLinks.mockResolvedValueOnce({ items: [{ projectId }] });
	getProject.mockRejectedValueOnce(new Error("Project unavailable"));
	listAttemptProjection.mockResolvedValueOnce({ data: [], hasMore: false });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceWorkPanel workspaceId="workspace-1" />
				</QueryClientProvider>,
			);
		});
		const manageButton = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Manage projects",
		);
		await act(async () => manageButton!.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(getProject.mock.lastCall?.[0].id).toBe(projectId);
			expect(client.isFetching()).toBe(0);
			const dialog = document.querySelector('[role="dialog"]');
			expect(
				dialog?.querySelector('button[aria-label^="Remove "]'),
			).toBeTruthy();
		});
		expect(
			document.querySelector('[role="dialog"]')?.textContent,
		).not.toContain(projectId);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("shows saved due dates and keeps only yesterday's open tasks when filtering", async () => {
	const now = vi
		.spyOn(Date, "now")
		.mockReturnValue(Date.parse("2026-12-29T07:30:00Z"));
	setOsFormattingPreferences({
		locale: "en-US",
		timezone: "America/Los_Angeles",
	});
	getPreferences.mockResolvedValueOnce({
		preferences: {
			...DEFAULT_OS_USER_PREFERENCES,
			locale: "en-US",
			timezone: "America/Los_Angeles",
		},
		revision: 0,
	});
	const rows = [
		{
			id: "yesterday",
			title: "Yesterday task",
			dueDate: "2026-12-27",
			disposition: "proposed",
		},
		{
			id: "today",
			title: "Today task",
			dueDate: "2026-12-28",
			disposition: "accepted",
		},
		{
			id: "undated",
			title: "Undated task",
			dueDate: null,
			disposition: "accepted",
		},
		{
			id: "finished",
			title: "Finished task",
			dueDate: "2026-12-27",
			disposition: "completed",
		},
	].map((row) => ({ priority: "normal", projectId: "failed", ...row }));
	listAttemptProjection.mockResolvedValue({ data: [], hasMore: false });
	listWork.mockImplementation(async ({ projectId, openOnly }) => {
		const data =
			projectId === "failed"
				? rows.filter(
						(row) => (row.disposition !== "completed") === Boolean(openOnly),
					)
				: [];
		return { data, pagination: { total: data.length } };
	});
	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceWorkPanel workspaceId="workspace-1" />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(host.textContent).toContain("Finished task"));
		expect(
			host.querySelector('time[datetime="2026-12-28"]')?.textContent,
		).toContain("Dec 28");
		const board = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Board",
		)!;
		await act(async () => board.click());
		expect(host.querySelector('time[datetime="2026-12-28"]')).toBeTruthy();
		const selectYesterday = () =>
			host.querySelector<HTMLElement>('[aria-label="Select Yesterday task"]')!;
		await act(async () => selectYesterday().click());
		expect(selectYesterday().getAttribute("aria-checked")).toBe("true");
		const overdue = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Overdue",
		)!;
		await act(async () => overdue.click());
		expect(selectYesterday().getAttribute("aria-checked")).toBe("false");
		expect(host.textContent).toContain("Yesterday task");
		expect(host.textContent).not.toMatch(
			/Today task|Undated task|Finished task/,
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		listWork.mockImplementation(async () => ({
			data: [],
			pagination: { total: 0 },
		}));
		now.mockRestore();
		setOsFormattingPreferences({ locale: null, timezone: null });
	}
});

it("lets a failed schedule save be retried, but requires reload for a conflict", async () => {
	updateSpecification
		.mockRejectedValueOnce(new Error("Failed to fetch"))
		.mockRejectedValueOnce(new Error("Failed to fetch"))
		.mockRejectedValueOnce({ code: "CONFLICT", message: "Work changed" });
	const item = {
		id: "work-1",
		title: "Plan the handoff",
		version: 2,
		startAt: "2026-12-17T00:00:00.000Z",
		durationDays: 3,
	} as WorkItem;
	const close = vi.fn();
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const dialog = () => document.querySelector('[role="dialog"]')!;
	const saveButton = () =>
		dialog().querySelector<HTMLButtonElement>('[type="submit"]')!;
	const clearDate = () =>
		dialog().querySelector<HTMLButtonElement>(
			'[aria-label="Clear Start date"]',
		)!;
	const waitForMessage = (message: string) =>
		vi.waitFor(async () => {
			await act(async () => {});
			expect(dialog().textContent).toContain(message);
		});

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ScheduleDialog item={item} close={close} />
				</QueryClientProvider>,
			);
		});
		await act(async () => saveButton().click());
		await waitForMessage("Your changes could not be saved. Try again.");

		await act(async () => saveButton().click());
		await waitForMessage("Your changes could not be saved. Try again.");
		expect(updateSpecification.mock.calls[1]).toEqual(
			updateSpecification.mock.calls[0],
		);
		await act(async () => clearDate().click());
		expect(dialog().textContent).not.toContain(
			"Your changes could not be saved.",
		);
		await act(async () => saveButton().click());
		await waitForMessage("Work changed");
		expect(updateSpecification).toHaveBeenLastCalledWith(
			expect.objectContaining({ startAt: null, durationDays: 3 }),
		);
		expect(saveButton().disabled).toBe(true);
		expect(close).not.toHaveBeenCalled();
		const reload = [...dialog().querySelectorAll("button")].find(
			(button) => button.textContent === "Reload latest",
		);
		await act(async () => reload!.click());
		expect(close).toHaveBeenCalledOnce();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("reads only open Work again on a live notice, and history when Work finishes", async () => {
	const row = (id: string, disposition: string) => ({
		id,
		title: id,
		disposition,
		priority: "normal",
		projectId: "large",
		startAt: null,
	});
	let open = [row("open-1", "accepted"), row("open-2", "accepted")];
	const finished = Array.from({ length: 2_500 }, (_, index) =>
		row(`done-${index}`, "completed"),
	);
	const originalListLinks = listLinks.getMockImplementation()!;
	listLinks.mockResolvedValue({ items: [{ projectId: "large" }] });
	listAttemptProjection.mockResolvedValue({ data: [], hasMore: false });
	listWork.mockClear();
	listWork.mockImplementation(async ({ projectId, openOnly, offset }) => {
		const rows = projectId === "large" ? (openOnly ? open : finished) : [];
		return {
			data: rows.slice(offset, offset + 100),
			pagination: { total: rows.length },
		};
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const settled = () =>
		vi.waitFor(async () => {
			expect(client.isFetching()).toBe(0);
			// Render the last answer, and start any read that follows from it.
			await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
			expect(client.isFetching()).toBe(0);
			expect(host.querySelector('a[href="/work/items/done-0"]')).toBeTruthy();
		});
	// What installLiveQueryUpdates does for a Work notice.
	const notice = async () => {
		listWork.mockClear();
		await act(() =>
			client.invalidateQueries({
				predicate: (query) => query.meta?.live === true,
			}),
		);
		await settled();
		return listWork.mock.calls
			.filter(([input]) => input.projectId === "large")
			.map(([input]) => [input.openOnly ? "open" : "finished", input.offset]);
	};

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceWorkPanel workspaceId="workspace-1" />
				</QueryClientProvider>,
			);
		});
		await settled();
		expect(
			listWork.mock.calls.filter(([input]) => input.projectId === "large"),
		).toHaveLength(2);

		const more = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Show more finished work",
		);
		await act(async () => more!.click());
		await settled();
		expect(
			listWork.mock.calls.filter(([input]) => input.projectId === "large"),
		).toHaveLength(3);
		expect(host.querySelector('a[href="/work/items/done-199"]')).toBeTruthy();

		expect(await notice()).toEqual([["open", 0]]);

		open = [row("open-1", "accepted")];
		finished.unshift(row("open-2", "completed"));
		expect(await notice()).toEqual([
			["open", 0],
			["finished", 0],
			["finished", 100],
		]);
		expect(
			host.querySelector(
				'section[aria-label="Completed"] a[href="/work/items/open-2"]',
			),
		).toBeTruthy();
		expect(await notice()).toEqual([["open", 0]]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		listLinks.mockImplementation(originalListLinks);
	}
});

it("moves only the selected List and Board tasks, and names a refused task", async () => {
	const rows = [
		{ id: "proposal", title: "Draft plan", disposition: "proposed" },
		{ id: "accepted", title: "Review plan", disposition: "accepted" },
		{ id: "untouched", title: "Unrelated task", disposition: "accepted" },
	].map((row, i) => ({
		...row,
		projectId: "failed",
		version: i + 1,
		priority: "normal",
	}));
	const originalList = listWork.getMockImplementation()!;
	listWork.mockImplementation(async ({ projectId, openOnly }) => {
		const data = openOnly && projectId === "failed" ? rows : [];
		return { data, pagination: { total: data.length } };
	});
	listAttemptProjection.mockResolvedValue({ data: [], hasMore: false });
	updateSpecification
		.mockClear()
		.mockResolvedValueOnce({ version: 2 })
		.mockRejectedValueOnce({ code: "CONFLICT", message: "Work changed" });

	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(node) => node.textContent?.trim() === label,
		);
	const control = (label: string) =>
		document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
	const click = async (find: () => HTMLElement | null | undefined) => {
		const node = await vi.waitFor(() => {
			const result = find();
			expect(result).toBeTruthy();
			return result;
		});
		await act(async () => node!.click());
	};
	const dialog = () => document.querySelector('[role="dialog"]');

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceWorkPanel workspaceId="workspace-1" />
				</QueryClientProvider>,
			),
		);
		await click(() => control("Select Draft plan"));
		await click(() => button("Board"));
		expect(control("Select Draft plan")?.getAttribute("aria-checked")).toBe(
			"true",
		);
		await click(() => control("Select Review plan"));
		await click(() => button("Change tasks"));
		expect(dialog()?.textContent).toContain("Change 2 tasks");
		expect(dialog()?.textContent).toContain(
			"Draft plan · First project · Proposed",
		);
		expect(dialog()?.textContent).not.toContain("Unrelated task");
		await click(() => control("Destination project"));
		await click(() =>
			[...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
				(node) => node.textContent === "Second project",
			),
		);
		await click(() => button("Change 2 tasks"));
		await vi.waitFor(() => {
			expect(dialog()?.textContent).toContain("1 task changed.");
			expect(dialog()?.textContent).toContain(
				"Review plan · The change could not be confirmed. Work changed",
			);
		});
		expect(updateSpecification.mock.calls).toEqual([
			[{ id: "proposal", expectedWorkItemVersion: 1, projectId: "truncated" }],
			[{ id: "accepted", expectedWorkItemVersion: 2, projectId: "truncated" }],
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		listWork.mockImplementation(originalList);
	}
});

it("undoes a bulk change once and leaves a task edited since", async () => {
	const items = [
		{ title: "Keep", priority: "low", disposition: "accepted" },
		{ title: "Edited since", priority: "normal", disposition: "accepted" },
		{ title: "Done", priority: "normal", disposition: "completed" },
	].map((row) => ({
		...row,
		id: row.title,
		version: 4,
	})) as React.ComponentProps<typeof WorkspaceWorkBulkDialog>["items"];
	updateSpecification
		.mockReset()
		.mockResolvedValueOnce({ version: 5 })
		.mockResolvedValueOnce({ version: 5 })
		.mockResolvedValueOnce({ version: 6 })
		.mockRejectedValueOnce({
			code: "CONFLICT",
			data: { currentWorkItemVersion: 6 },
		});
	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const click = async (find: () => HTMLElement | null | undefined) => {
		const node = await vi.waitFor(() => {
			const result = find();
			expect(result).toBeTruthy();
			return result;
		});
		await act(async () => node!.click());
	};
	const named = (selector: string, label: string) => () =>
		[...document.querySelectorAll<HTMLElement>(selector)].find(
			(node) => node.textContent === label,
		);
	const dialog = () => document.querySelector('[role="dialog"]')?.textContent;
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceWorkBulkDialog
						items={items}
						projectName={() => "Project"}
						onClose={vi.fn()}
					/>
				</QueryClientProvider>,
			),
		);
		await click(() =>
			document.querySelector<HTMLElement>('[aria-label="Task action"]'),
		);
		await click(named('[role="option"]', "Set priority"));
		await click(() =>
			document.querySelector<HTMLElement>('[aria-label="New priority"]'),
		);
		await click(named('[role="option"]', "High"));
		expect(dialog()).toContain("2 of 3 tasks will change · 1 skipped");
		expect(dialog()).toContain("Done · Finished tasks can’t be changed");
		await click(named("button", "Change 2 tasks"));
		await click(named("button", "Undo 2 tasks"));
		await vi.waitFor(() =>
			expect(dialog()).toContain(
				"Edited since · It was edited after your change, so it was left as it is.",
			),
		);
		expect(dialog()).toContain("Earlier values restored on 1 task.");
		expect(updateSpecification.mock.calls.slice(2)).toEqual([
			[{ id: "Keep", expectedWorkItemVersion: 5, priority: "low" }],
			[{ id: "Edited since", expectedWorkItemVersion: 5, priority: "normal" }],
		]);
		expect(named("button", "Undo 2 tasks")()).toBeUndefined();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
it("reports an incomplete group move and removes only the chosen membership", async () => {
	const source = { id: "source", title: "Current group" };
	const other = { id: "other", title: "Other group" };
	const destination = { id: "destination", title: "Destination group" };
	const items = ["First task", "Second task"].map((title, index) => ({
		id: `task-${index}`,
		title,
		disposition: "accepted",
		version: 1,
		epics: [source, other],
	})) as React.ComponentProps<typeof WorkspaceWorkBulkDialog>["items"];

	listCases.mockResolvedValueOnce({
		data: [source, other, destination],
		nextCursor: null,
	});
	getWork.mockImplementation(async ({ id }) => ({
		workItem: items.find((item) => item.id === id),
		epics: [source, other],
	}));
	attachGroup
		.mockResolvedValueOnce({})
		.mockRejectedValueOnce(new Error("Group access changed"));
	detachGroup.mockRejectedValueOnce(new Error("Membership changed"));
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const choose = async (control: string, label: string) => {
		await act(async () =>
			document.querySelector<HTMLElement>(`[aria-label="${control}"]`)!.click(),
		);
		const option = await vi.waitFor(() => {
			const result = [
				...document.querySelectorAll<HTMLElement>('[role="option"]'),
			].find((node) => node.textContent === label);
			expect(result).toBeTruthy();
			return result;
		});
		await act(async () => option!.click());
	};

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceWorkBulkDialog
						items={items}
						projectName={() => "Project"}
						onClose={vi.fn()}
					/>
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() =>
			expect(document.querySelector('[aria-label="Task action"]')).toBeTruthy(),
		);
		await choose("Task action", "Move to work group");
		await choose("Source work group", source.title);
		await choose("Destination work group", destination.title);
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[role="dialog"] [type="submit"]')!
				.click(),
		);
		await vi.waitFor(() => {
			const text = document.querySelector('[role="dialog"]')?.textContent;
			expect(text).toContain(
				"First task · Task is in Destination group. Removing it from the previous group could not be confirmed.",
			);
			expect(text).toContain(
				"Second task · The change could not be confirmed. Group access changed",
			);
		});
		expect(attachGroup.mock.calls).toEqual([
			[{ caseId: destination.id, workItemId: items[0]!.id }],
			[{ caseId: destination.id, workItemId: items[1]!.id }],
		]);
		expect(detachGroup.mock.calls).toEqual([
			[{ caseId: source.id, workItemId: items[0]!.id }],
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
