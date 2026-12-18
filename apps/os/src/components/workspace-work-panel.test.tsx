import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { WorkspaceWorkPanel } from "./workspace-work-panel";
import { useWorkspaceWorkProjects } from "./workspace-work-projects";
import { ScheduleDialog } from "./workspace-work-schedule-dialog";

const {
	listAttemptProjection,
	updateSpecification,
	listLinks,
	listProjects,
	getProject,
} = vi.hoisted(() => ({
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
		projects: {
			list: listProjects,
			get: getProject,
		},
		workItems: {
			list: async () => ({ data: [], pagination: { total: 0 } }),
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
			(button) => button.textContent === "Retry",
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
			expect(listAttemptProjection).toHaveBeenCalledTimes(2);
			expect(retryButton()?.disabled).toBe(false);
		});

		listAttemptProjection.mockClear();
		listAttemptProjection.mockReturnValueOnce(retryResponse.promise);
		await act(async () => retryButton()!.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(retryButton()?.disabled).toBe(true);
		});
		expect(listAttemptProjection).toHaveBeenCalledTimes(1);
		expect(listAttemptProjection.mock.calls[0]?.[0]).toMatchObject({
			projectId: "failed",
		});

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
	const projectQuery = osQuery.projects.get.queryOptions({
		input: { id: projectId },
	});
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
		expect(manageButton).toBeDefined();
		await act(async () => manageButton!.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(client.getQueryState(projectQuery.queryKey)?.status).toBe("error");
		});
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("Linked project");
		expect(dialog?.textContent).not.toContain(projectId);
		expect(dialog?.textContent).toContain("Details unavailable");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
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
		expect(saveButton().disabled).toBe(false);
		expect(close).not.toHaveBeenCalled();

		await act(async () => saveButton().click());
		await waitForMessage("Your changes could not be saved. Try again.");
		expect(updateSpecification.mock.calls[1]).toEqual(
			updateSpecification.mock.calls[0],
		);
		await act(async () => clearDate().click());
		expect(dialog().textContent).not.toContain(
			"Your changes could not be saved.",
		);
		expect(close).not.toHaveBeenCalled();

		await act(async () => saveButton().click());
		await waitForMessage("Work changed");
		expect(updateSpecification).toHaveBeenLastCalledWith(
			expect.objectContaining({ startAt: null, durationDays: 3 }),
		);
		expect(saveButton().disabled).toBe(true);
		expect(dialog().textContent).toContain("Reload latest");
		expect(close).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
