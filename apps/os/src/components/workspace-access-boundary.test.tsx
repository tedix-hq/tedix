import {
	onlineManager,
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	events: vi.fn(),
	dispose: vi.fn(),
	retired: vi.fn(),
}));
vi.mock("@/lib/api", () => {
	// Only the access read and the event stream are real here. Every other API path is a
	// callable stub so workspace-wide query keys (invalidated on each event)
	// can still be built.
	const overrides: Record<string, unknown> = {
		"osCollaborators.access": mocks.access,
	};
	const stub = (path: string[]): unknown =>
		new Proxy(() => Promise.resolve({}), {
			get(_target, key) {
				if (typeof key === "symbol" || key === "then") return undefined;
				const next = [...path, key];
				return overrides[next.join(".")] ?? stub(next);
			},
		});
	return { osApi: stub([]), osWorkspaceEventStream: mocks.events };
});
vi.mock("@/lib/capability-lifecycle", () => ({
	disposeOsCapabilities: mocks.dispose,
}));
vi.mock("@/components/shared-workspace-page", () => ({
	SharedWorkspacePage: () => <div>Reopened workspace</div>,
}));
import {
	WorkspaceAccessBoundary,
	WORKSPACE_ACCESS_CHECK_MS,
} from "./workspace-access-boundary";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
	// Unless a test opens the stream, the server events are unreachable and the
	// boundary keeps its fast access check.
	mocks.events.mockRejectedValue({
		code: "INTERNAL_SERVER_ERROR",
		status: 503,
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
});

describe("open workspace permission changes", () => {
	it("does not mount private Canvas from cached build access when initial verification fails", async () => {
		vi.useFakeTimers();
		mocks.access.mockRejectedValue({ code: "INTERNAL_SERVER_ERROR" });
		const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		client.setQueryData(
			osQuery.osCollaborators.access.queryOptions({
				input: { workspaceId: id },
			}).queryKey,
			{ role: "build", leave: "organization" },
		);
		const root = createRoot(document.createElement("div"));
		const PrivateCanvas = vi.fn(() => null);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<WorkspaceAccessBoundary workspaceId={id}>
							<PrivateCanvas />
						</WorkspaceAccessBoundary>
					</QueryClientProvider>,
				);
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(PrivateCanvas).not.toHaveBeenCalled();
		} finally {
			act(() => root.unmount());
			client.clear();
		}
	});

	it("reopens a verified workspace only while the browser is offline", async () => {
		const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
		onlineManager.setOnline(false);
		const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		client.setQueryData(
			osQuery.osCollaborators.access.queryOptions({
				input: { workspaceId: id },
			}).queryKey,
			{ role: "build", leave: "organization" },
		);
		const root = createRoot(document.createElement("div"));
		const PrivateCanvas = vi.fn(() => null);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<WorkspaceAccessBoundary workspaceId={id}>
							<PrivateCanvas />
						</WorkspaceAccessBoundary>
					</QueryClientProvider>,
				);
			});
			expect(PrivateCanvas).toHaveBeenCalled();
			// Back online, a refused check still retires it.
			mocks.access.mockRejectedValue({ code: "FORBIDDEN", status: 403 });
			onLine.mockReturnValue(true);
			await act(async () => {
				onlineManager.setOnline(true);
				await new Promise((resolve) => setTimeout(resolve, 20));
			});
			expect(mocks.dispose).toHaveBeenCalled();
		} finally {
			act(() => root.unmount());
			client.clear();
			onlineManager.setOnline(true);
			onLine.mockRestore();
		}
	});

	it.each([
		["had already failed", true],
		["fails after the page is drawn", false],
	])(
		"waits for the page's own check when the check from the click %s",
		async (_name, failsFirst) => {
			const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
			const checks: PromiseWithResolvers<{ role: string }>[] = [];
			mocks.access.mockImplementation(() => {
				const check = Promise.withResolvers<{ role: string }>();
				checks.push(check);
				return check.promise;
			});
			const fail = (index: number) =>
				act(async () => {
					checks[index]!.reject({ code: "INTERNAL_SERVER_ERROR" });
					await new Promise((resolve) => setTimeout(resolve, 5));
				});
			const client = new QueryClient({
				defaultOptions: { queries: { retry: false } },
			});
			const container = document.createElement("div");
			const root = createRoot(container);
			const error = "We couldn't load this workspace";
			try {
				void client.prefetchQuery(
					osQuery.osCollaborators.access.queryOptions({
						input: { workspaceId: id },
						staleTime: 0,
						retry: false,
					}),
				);
				await vi.waitFor(() => expect(checks).toHaveLength(1));
				if (failsFirst) await fail(0);
				await act(async () => {
					root.render(
						<QueryClientProvider client={client}>
							<WorkspaceAccessBoundary workspaceId={id}>
								<div>Live editor and chat</div>
							</WorkspaceAccessBoundary>
						</QueryClientProvider>,
					);
				});
				if (!failsFirst) await fail(0);
				expect(checks).toHaveLength(2);
				expect(container.textContent).not.toContain(error);
				expect(container.querySelector("[aria-busy]")).not.toBeNull();

				await fail(1);
				expect(container.textContent).toContain(error);
				const retry = Array.from(container.querySelectorAll("button")).find(
					(button) => button.textContent === "Try again",
				);
				await act(async () => retry!.click());
				expect(checks).toHaveLength(3);
				expect(container.textContent).toContain(error);
				await act(async () => {
					checks[2]!.resolve({ role: "build" });
					await new Promise((resolve) => setTimeout(resolve, 5));
				});
				expect(container.textContent).toBe("Live editor and chat");
			} finally {
				act(() => root.unmount());
				client.clear();
			}
		},
	);

	it.each(["use", "removed", "signed-out"])(
		"retires the live view within one poll after access becomes %s",
		async (role) => {
			vi.useFakeTimers();
			mocks.access.mockResolvedValue({ role: "build" });
			const client = new QueryClient({
				defaultOptions: { queries: { retry: false } },
			});
			const container = document.createElement("div");
			const root = createRoot(container);
			function LiveView() {
				useEffect(() => () => mocks.retired(), []);
				return <div>Live editor and chat</div>;
			}
			try {
				await act(async () => {
					root.render(
						<QueryClientProvider client={client}>
							<WorkspaceAccessBoundary workspaceId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa">
								<LiveView />
							</WorkspaceAccessBoundary>
						</QueryClientProvider>,
					);
				});
				await act(async () => {
					await vi.advanceTimersByTimeAsync(1);
				});
				expect(container.textContent).toContain("Live editor and chat");
				if (role === "removed" || role === "signed-out")
					mocks.access.mockRejectedValue({
						code: role === "removed" ? "FORBIDDEN" : "UNAUTHORIZED",
					});
				else mocks.access.mockResolvedValue({ role });
				await act(async () => {
					await vi.advanceTimersByTimeAsync(WORKSPACE_ACCESS_CHECK_MS + 1);
				});
				expect(container.textContent).toBe("Reopened workspace");
				expect(mocks.retired).toHaveBeenCalledOnce();
				expect(mocks.dispose).toHaveBeenCalledOnce();
			} finally {
				act(() => root.unmount());
				client.clear();
			}
		},
	);

	it("recovers by itself from a server failure while the event stream stays open", async () => {
		vi.useFakeTimers();
		mocks.access.mockResolvedValue({ role: "build" });
		mocks.events.mockResolvedValue(
			(async function* () {
				yield { cursor: 1, kinds: [] };
				await new Promise(() => {});
			})(),
		);
		const files = vi.fn().mockResolvedValue("Files");
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		const root = createRoot(container);
		function Files() {
			const read = useQuery({ queryKey: ["files"], queryFn: files });
			return <div>{read.isError ? "Files are unavailable" : read.data}</div>;
		}
		const wait = (ms: number) =>
			act(async () => {
				await vi.advanceTimersByTimeAsync(ms);
			});
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<WorkspaceAccessBoundary workspaceId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa">
							<Files />
						</WorkspaceAccessBoundary>
					</QueryClientProvider>,
				);
			});
			await wait(100);
			const checks = mocks.access.mock.calls.length;
			await wait(WORKSPACE_ACCESS_CHECK_MS * 3);
			// The stream is open: nothing polls.
			expect(mocks.access).toHaveBeenCalledTimes(checks);

			mocks.access.mockRejectedValue({ status: 503 });
			files.mockRejectedValue({ status: 503 });
			await act(async () => {
				void client.refetchQueries();
			});
			await wait(20_000);
			expect(container.textContent).toContain("Files are unavailable");
			expect(container.textContent).toMatch(/Connection lost|Reconnecting/);

			mocks.access.mockResolvedValue({ role: "build" });
			files.mockResolvedValue("Files");
			await wait(12_000);
			expect(container.textContent).toBe("Files");
		} finally {
			act(() => root.unmount());
			client.clear();
		}
	});
});
