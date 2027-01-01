import type { OsWorkspaceEventKind } from "@tedix/api-contract/schemas/os-collaborators";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useWorkspaceEventStream } from "./workspace-event-stream";

const { open, reconcile } = vi.hoisted(() => ({
	open: vi.fn(),
	reconcile: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ osWorkspaceEventStream: open }));
const live = vi.hoisted(() => ({ notice: (_notice: string) => {} }));
vi.mock("@/lib/live-changes", () => ({
	subscribeLiveChanges: (listener: { onNotice: (notice: string) => void }) => {
		live.notice = listener.onNotice;
		return () => {};
	},
}));
vi.mock("@/lib/live-workspace-projection", () => ({
	reconcileLiveWorkspace: reconcile,
}));
vi.mock("@/lib/os-query-options", () => {
	const reads = (name: string) => ({
		key: ({ input }: { input: { workspaceId: string } }) => [
			name,
			input.workspaceId,
		],
	});
	return {
		osQueryKeys: { outputs: () => ["outputs"] },
		osQuery: {
			osCollaborators: { access: reads("access") },
			osAppRuntime: { client: reads("app") },
			osWorkspaces: {
				resources: { list: reads("resources") },
				gadgets: { list: reads("gadgets"), get: reads("gadget") },
			},
		},
	};
});

type Hint = { cursor: number; kinds: OsWorkspaceEventKind[] };
type Connection = {
	send: (hint: Hint) => void;
	end: () => void;
	fail: (error: unknown) => void;
};

const workspaceId = "workspace-1";
let connections: Connection[];
beforeEach(() => {
	vi.useFakeTimers();
	connections = [];
	open.mockReset().mockImplementation(
		async (_input: unknown, { signal }: { signal: AbortSignal }) =>
			new ReadableStream<Hint>({
				start(controller) {
					connections.push({
						send: (hint) => controller.enqueue(hint),
						end: () => controller.close(),
						fail: (error) => controller.error(error),
					});
					signal.addEventListener("abort", () =>
						controller.error(signal.reason),
					);
				},
			}),
	);
	reconcile.mockReset();
});
afterEach(() => {
	vi.useRealTimers();
});

const advance = (ms: number) =>
	act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});

async function follow() {
	const client = new QueryClient();
	client.setQueryData(["resources", workspaceId], ["photo"]);
	client.setQueryData(["access", workspaceId], { role: "build" });
	const container = document.createElement("div");
	const root = createRoot(container);
	function StreamStatus() {
		return String(useWorkspaceEventStream(workspaceId));
	}
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<StreamStatus />
			</QueryClientProvider>,
		),
	);
	connections[0]?.send({ cursor: 7, kinds: [] });
	await advance(0);
	const cacheFiles = () =>
		client.setQueryData(["resources", workspaceId], ["photo"]);
	return {
		container,
		cacheFiles,
		stale: (name: string) =>
			client.getQueryState([name, workspaceId])?.isInvalidated,
		unmount: () => act(() => root.unmount()),
	};
}

it("reads files on a hint and resumes a stream the server ended without reading again", async () => {
	const page = await follow();
	expect(page.container.textContent).toBe("true");
	expect(page.stale("resources")).toBe(true);
	page.cacheFiles();
	expect(page.stale("resources")).toBe(false);

	connections[0]?.send({ cursor: 8, kinds: ["files"] });
	await advance(3_000);
	expect(page.stale("resources")).toBe(true);

	connections[0]?.end();
	await advance(1_000);
	expect(open.mock.calls[1]?.[0]).toEqual({ workspaceId, after: 8 });
	connections[1]?.send({ cursor: 8, kinds: [] });
	await advance(0);
	expect(page.container.textContent).toBe("true");
	expect(reconcile).not.toHaveBeenCalled();
	page.unmount();
});

it("notices a stream that went silent and reads everything again once it reconnects", async () => {
	const page = await follow();
	await advance(60_000);
	expect(page.container.textContent).toBe("false");

	await advance(1_000);
	expect(open.mock.calls[1]?.[0]).toEqual({ workspaceId, after: undefined });
	connections[1]?.send({ cursor: 9, kinds: [] });
	await advance(0);
	expect(page.container.textContent).toBe("true");
	expect(page.stale("resources")).toBe(true);
	expect(reconcile).toHaveBeenCalledTimes(1);
	page.unmount();
});

it("rechecks access at once when the server refuses the stream, and again when access may be back", async () => {
	const page = await follow();
	connections[0]?.fail({ code: "FORBIDDEN", status: 403 });
	await advance(0);
	expect(page.stale("access")).toBe(true);
	expect(page.container.textContent).toBe("false");

	live.notice("unread");
	await advance(0);
	expect(open).toHaveBeenCalledTimes(2);
	connections[1]?.send({ cursor: 9, kinds: [] });
	await advance(0);
	expect(page.container.textContent).toBe("true");
	expect(reconcile).toHaveBeenCalledTimes(1);
	page.unmount();
});

it("holds no stream while the tab is hidden and picks up missed events on return", async () => {
	const page = await follow();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
	const signal = open.mock.calls[0]?.[1].signal as AbortSignal;
	await act(async () => document.dispatchEvent(new Event("visibilitychange")));
	await advance(120_000);
	expect(signal.aborted).toBe(true);
	expect(open).toHaveBeenCalledTimes(1);

	hidden.mockRestore();
	await act(async () => document.dispatchEvent(new Event("visibilitychange")));
	expect(open.mock.calls[1]?.[0]).toEqual({ workspaceId, after: 7 });
	connections[1]?.send({ cursor: 8, kinds: ["files"] });
	await advance(0);
	expect(page.container.textContent).toBe("true");
	expect(page.stale("resources")).toBe(true);
	page.unmount();
});
