import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkspaceActivityItem } from "@tedix/api-contract/schemas/workspace-feed";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { LiveChangeNotice } from "@tedix/api-contract/schemas/dispatcher-health";
import { installLiveQueryUpdates } from "@/lib/live-changes";
import { WorkspaceActivity } from "./workspace-activity";
import { workspaceActivityEntries } from "./workspace-activity-entries";

const { activity, server } = vi.hoisted(() => {
	const queued: string[] = [];
	let wake: (() => void) | undefined;
	return {
		activity: vi.fn(),
		server: {
			push(notice: string) {
				queued.push(notice);
				wake?.();
			},
			async *stream() {
				for (;;) {
					while (queued.length) yield queued.shift();
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
			},
		},
	};
});
const push = (notice: LiveChangeNotice) => server.push(notice);
vi.mock("@/lib/api", () => ({
	osSupervisorStream: async () => server.stream(),
	osApi: {
		osWorkspaces: {
			workspaces: { activity, readBrief: async () => ({}) },
			outputs: { list: async () => ({ items: [] }) },
			inspections: { history: async () => ({ items: [] }) },
		},
		osCollaborators: {
			presence: async () => ({ userId: "viewer" }),
		},
		tedis: { list: async () => ({ data: [] }) },
		workAgentSessions: { attention: vi.fn() },
	},
}));
vi.mock("./workspace-app-triggers", () => ({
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

it("names the member for each file operation and only credits the agent for its own move", () => {
	const file = fileCreated(1);
	const actor = { kind: "user" as const, id: "member" };
	const row = (
		seq: number,
		operation: string,
		folderPath?: string | null,
		traceId?: string,
	): WorkspaceActivityItem => ({
		...file,
		id: `activity-${seq}`,
		seq,
		kind: "run",
		actor,
		actorName: "Kai Rivera",
		title: "contract.docx",
		action: {
			resource: "outputs",
			operation,
			outcome: "applied",
			surface: "output_metadata",
			revisionId: file.changeRecordId,
			folderPath,
			traceId,
		},
	});
	const legacy = row(6, "update_metadata");
	const entries = workspaceActivityEntries(
		[
			{
				...legacy,
				actor: { kind: "service", id: "workspace_object" },
				action: { ...legacy.action!, surface: "workspace_object" },
			},
			row(5, "setFolder", null, "turn-1"),
			row(4, "restore"),
			row(3, "archive"),
			row(2, "setFolder", "Handbook/Safety"),
			row(1, "rename"),
		],
		workspaceId,
		{ viewerId: "owner" },
	);
	expect(
		entries.map(({ lead, file, tail }) => `${lead} ${file?.title}${tail}`),
	).toEqual([
		"Someone changed the details of contract.docx",
		"The agent moved contract.docx to the main Files list",
		"Kai Rivera restored contract.docx",
		"Kai Rivera archived contract.docx",
		"Kai Rivera moved contract.docx to Handbook/Safety",
		"Kai Rivera renamed contract.docx",
	]);
});

it("reads only the newest page again on a pushed notice and keeps older activity in order", async () => {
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
	const uninstall = installLiveQueryUpdates(client);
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

		// No polling: time alone reads nothing.
		await act(async () => vi.advanceTimersByTimeAsync(60_000));
		expect(requestedCursors()).toEqual([undefined, "before-3", "before-2"]);

		// "connected" reads after the subscription, so nothing falls between.
		newest = page([4, 3], "before-3");
		await act(async () => {
			push("connected");
			await vi.advanceTimersByTimeAsync(600);
		});
		await act(async () => vi.advanceTimersByTimeAsync(1));
		await act(async () => vi.advanceTimersByTimeAsync(1));
		expect(requestedCursors()).toEqual([
			undefined,
			"before-3",
			"before-2",
			undefined,
		]);
		expect(renderedFiles()).toEqual(["File 4", "File 3", "File 2", "File 1"]);

		newest = page([5, 4], "before-4");
		await act(async () => {
			push("activity");
			await vi.advanceTimersByTimeAsync(30_000);
		});
		await act(async () => vi.advanceTimersByTimeAsync(1));
		await act(async () => vi.advanceTimersByTimeAsync(1));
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
		uninstall();
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.useRealTimers();
	}
});
