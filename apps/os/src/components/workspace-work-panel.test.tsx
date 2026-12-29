import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkspaceWorkPanel } from "./workspace-work-panel";
import { useWorkspaceWorkProjects } from "./workspace-work-projects";
import { ScheduleDialog } from "./workspace-work-schedule-dialog";
import { setOsFormattingPreferences } from "@/lib/format";

const {
	listAttemptProjection,
	listWork,
	updateSpecification,
	listLinks,
	listProjects,
	getProject,
} = vi.hoisted(() => ({
	listWork: vi.fn(
		async (_input: {
			projectId: string;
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
	getProject: vi.fn(async ({ id }: { id: string }) => ({ id, name: id })),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			work: {
				listProjects: listLinks,
			},
		},
		userSettings: {
			getContext: async () => ({
				authority: { permissions: ["tedis:update"] },
			}),
		},
		projects: {
			list: listProjects,
			get: getProject,
		},
		workItems: {
			list: listWork,
			listCases: async () => ({ data: [] }),
			listAttemptProjection,
			updateSpecification,
		},
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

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
		const overdue = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Overdue",
		)!;
		await act(async () => overdue.click());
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
	listWork.mockImplementation(async ({ openOnly, offset }) => {
		const rows = openOnly ? open : finished;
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
		return listWork.mock.calls.map(([input]) => [
			input.openOnly ? "open" : "finished",
			input.offset,
		]);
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
		expect(listWork).toHaveBeenCalledTimes(2);

		const more = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Show more finished work",
		);
		await act(async () => more!.click());
		await settled();
		expect(listWork).toHaveBeenCalledTimes(3);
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
