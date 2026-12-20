import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useWorkspaceEventStream } from "./workspace-event-stream";

const { events, reconcile } = vi.hoisted(() => ({
	events: vi.fn(),
	reconcile: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ osApi: { osCollaborators: { events } } }));
vi.mock("@/lib/live-workspace-projection", () => ({
	reconcileLiveWorkspace: reconcile,
}));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { outputs: () => ["outputs"] },
	osQuery: {
		osWorkspaces: {
			resources: {
				list: {
					key: ({ input }: { input: { workspaceId: string } }) => [
						"resources",
						input.workspaceId,
					],
				},
			},
		},
	},
}));

it("closes on the third consecutive held-poll timeout and reconciles on reconnect", async () => {
	vi.useFakeTimers();
	const timeout = new Error("API request timed out after 15000ms");
	events
		.mockResolvedValueOnce({ cursor: 7, kinds: [] })
		.mockRejectedValueOnce(timeout)
		.mockResolvedValueOnce({ cursor: 8, kinds: ["files"] })
		.mockRejectedValueOnce(timeout)
		.mockRejectedValueOnce(timeout)
		.mockRejectedValueOnce(timeout)
		.mockResolvedValueOnce({ cursor: 9, kinds: [] })
		.mockImplementation(() => new Promise(() => {}));

	const workspaceId = "workspace-1";
	const queryClient = new QueryClient();
	queryClient.setQueryData(["outputs", "library"], ["photo"]);
	queryClient.setQueryData(["resources", workspaceId], ["photo"]);
	const container = document.createElement("div");
	const root = createRoot(container);
	function StreamStatus() {
		return String(useWorkspaceEventStream(workspaceId));
	}
	const advance = (ms: number) =>
		act(async () => {
			await vi.advanceTimersByTimeAsync(ms);
		});

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={queryClient}>
					<StreamStatus />
				</QueryClientProvider>,
			);
		});
		expect(container.textContent).toBe("true");

		await advance(2_000);
		expect(container.textContent).toBe("true");
		expect(events.mock.calls[4]?.[0]).toMatchObject({ workspaceId, after: 8 });
		expect(
			queryClient.getQueryState(["outputs", "library"])?.isInvalidated,
		).toBe(true);
		expect(
			queryClient.getQueryState(["resources", workspaceId])?.isInvalidated,
		).toBe(true);

		await advance(1_000);
		expect(container.textContent).toBe("false");
		expect(reconcile).not.toHaveBeenCalled();

		await advance(1_000);
		expect(events.mock.calls[6]?.[0]).toEqual({ workspaceId });
		expect(container.textContent).toBe("true");
		expect(reconcile).toHaveBeenCalledExactlyOnceWith(queryClient, {
			workspaceId,
		});
	} finally {
		act(() => root.unmount());
		vi.useRealTimers();
	}
});
