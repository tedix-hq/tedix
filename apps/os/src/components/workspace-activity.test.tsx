import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkspaceActivityItem } from "@tedix/api-contract/schemas/workspace-feed";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkspaceActivity } from "./workspace-activity";

const { activity } = vi.hoisted(() => ({ activity: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			workspaces: { activity },
			outputs: { list: async () => ({ items: [] }) },
			inspections: { history: async () => ({ items: [] }) },
		},
		osCollaborators: {
			presence: async () => ({ userId: "viewer" }),
			list: async () => ({ collaborators: [] }),
		},
		tedis: { list: async () => ({ data: [] }) },
	},
}));
vi.mock("./workspace-app-connections", () => ({
	WorkspaceAppTriggers: () => null,
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const workspaceId = "00000000-0000-4000-8000-000000000001";

function fileCreated(seq: number): WorkspaceActivityItem {
	return {
		id: `activity-${seq}`,
		workspaceId,
		seq,
		kind: "output",
		entityId: `file-${seq}`,
		revision: 1,
		actor: { kind: "user", id: "viewer" },
		changeRecordId: `revision-${seq}`,
		title: `File ${seq}`,
		summary: null,
		occurredAt: `2026-12-18T08:00:0${seq}Z`,
		artifact: { outputId: `file-${seq}`, revisionId: `revision-${seq}` },
	};
}

it("polls only the newest page and keeps older activity in order across ticks", async () => {
	const page = (items: number[], next: string | null) => ({
		items: items.map(fileCreated),
		next,
		coverage: "recorded_only",
	});
	let newest = page([3], "before-3");
	activity.mockImplementation(async ({ before }: { before?: string }) => {
		if (before === "before-3") return page([2], "before-2");
		if (before === "before-2") return page([1], null);
		return newest;
	});

	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const renderedFiles = () =>
		Array.from(
			host.querySelectorAll("[data-workspace-activity-list] a"),
			(link) => link.textContent,
		);
	const requestedCursors = () =>
		activity.mock.calls.map(([input]) => input.before);

	vi.useFakeTimers();
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceActivity workspaceId={workspaceId} />
				</QueryClientProvider>,
			),
		);
		for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
			await act(async () => vi.advanceTimersByTimeAsync(1));
		}
		expect(requestedCursors()).toEqual([undefined, "before-3", "before-2"]);
		expect(renderedFiles()).toEqual(["File 3", "File 2", "File 1"]);

		newest = page([4, 3], "before-3");
		await act(async () => vi.advanceTimersByTimeAsync(15_000));
		expect(requestedCursors()).toEqual([
			undefined,
			"before-3",
			"before-2",
			undefined,
		]);
		expect(renderedFiles()).toEqual(["File 4", "File 3", "File 2", "File 1"]);

		newest = page([5, 4], "before-4");
		await act(async () => vi.advanceTimersByTimeAsync(15_000));
		expect(requestedCursors()).toEqual([
			undefined,
			"before-3",
			"before-2",
			undefined,
			undefined,
		]);
		expect(renderedFiles()).toEqual([
			"File 5",
			"File 4",
			"File 3",
			"File 2",
			"File 1",
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.useRealTimers();
	}
});
