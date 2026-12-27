import { useWorkspaceVerificationPaused } from "@/lib/workspace-verification";
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	work: vi.fn(),
	attempts: vi.fn(),
	context: vi.fn(),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () =>
		useQuery({
			queryKey: ["canvas-repo-context-test"],
			queryFn: mocks.context,
		}),
}));
vi.mock("@/components/work-repository-review", () => ({
	WorkRepositoryReview: ({ attempt }: { attempt: { id: string } }) => {
		const paused = useWorkspaceVerificationPaused();
		const [draft, setDraft] = useState("");
		return (
			<div data-attempt={attempt.id} data-paused={paused}>
				<button onClick={() => setDraft("unsynced")}>Type</button>
				{draft}
			</div>
		);
	},
}));
vi.mock("@/lib/query-options/work", () => ({
	workItemDetailQueryOptions: (id: string) => ({
		queryKey: ["canvas-repo-work-test", id],
		queryFn: () => mocks.work(id),
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		workItems: {
			listAttempts: {
				infiniteOptions: (options: {
					input: (cursor: unknown) => unknown;
					initialPageParam: unknown;
					getNextPageParam: (page: unknown) => unknown;
				}) => ({
					queryKey: ["canvas-repo-attempt-test"],
					initialPageParam: options.initialPageParam,
					getNextPageParam: options.getNextPageParam,
					queryFn: ({ pageParam }: { pageParam: unknown }) =>
						mocks.attempts(options.input(pageParam)),
				}),
			},
		},
	},
}));
import { CanvasRepositoryWorkpiece } from "./canvas-repository-workpiece";
(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const workspace = "11111111-1111-4111-8111-111111111111",
	work = "22222222-2222-4222-8222-222222222222",
	attempt = "33333333-3333-4333-8333-333333333333";
let host: HTMLDivElement,
	root: ReturnType<typeof createRoot>,
	client: QueryClient;
async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 25));
	});
}
async function mount() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<CanvasRepositoryWorkpiece
					workspaceId={workspace}
					workItemId={work}
					attemptId={attempt}
				/>
			</QueryClientProvider>,
		),
	);
}
async function verifyAgain() {
	await act(async () => {
		await client.invalidateQueries();
		await vi.advanceTimersByTimeAsync(1);
	});
}
beforeEach(() => {
	mocks.context.mockReset().mockResolvedValue({
		authority: { role: "owner", permissions: ["secrets:manage"] },
	});
	mocks.work.mockReset().mockResolvedValue({
		workItem: {
			id: work,
			title: "Existing coding Work",
			provenance: { workspaceId: workspace },
		},
	});
	mocks.attempts
		.mockReset()
		.mockResolvedValue({ data: [{ id: attempt }], nextCursor: null });
});
afterEach(async () => {
	if (root) await act(async () => root.unmount());
	host?.remove();
	client?.clear();
	vi.useRealTimers();
});
it("does not load Attempts when the Work belongs to another workspace", async () => {
	mocks.work.mockResolvedValue({
		workItem: { provenance: { workspaceId: "elsewhere" } },
	});
	await mount();
	await vi.waitFor(async () => {
		await flush();
		expect(mocks.work).toHaveBeenCalledWith(work);
		expect(host.querySelector('[aria-busy="true"]')).toBeNull();
	});
	expect(mocks.attempts).not.toHaveBeenCalled();
});
it("waits for access and lets an owner retry a failed check", async () => {
	let fail!: (error: Error) => void;
	mocks.context.mockImplementationOnce(
		() =>
			new Promise((_, reject) => {
				fail = reject;
			}),
	);
	await mount();
	expect(
		host.querySelector('[role="status"][aria-busy="true"]'),
	).not.toBeNull();
	expect(mocks.work).not.toHaveBeenCalled();

	fail(new Error("Connection lost"));
	await flush();
	expect(mocks.work).not.toHaveBeenCalled();
	const retry = Array.from(host.querySelectorAll("button")).find(
		(button) => button.textContent === "Try again",
	);
	act(() => retry!.click());
	await waitForReview();
});
async function waitForReview() {
	await vi.waitFor(async () => {
		await flush();
		expect(host.querySelector(`[data-attempt="${attempt}"]`)).not.toBeNull();
	});
}
it("does not substitute another Attempt when the exact session is absent", async () => {
	mocks.attempts.mockResolvedValue({
		data: [{ id: "other" }],
		nextCursor: null,
	});
	await mount();
	await vi.waitFor(async () => {
		await flush();
		expect(mocks.attempts).toHaveBeenCalled();
		expect(host.querySelector('[aria-busy="true"]')).toBeNull();
	});
	expect(host.querySelector("[data-attempt]")).toBeNull();
});
it("preserves an open repository and its local text through a background Work verification failure", async () => {
	await mount();
	await waitForReview();
	vi.useFakeTimers();
	act(() => host.querySelector("button")!.click());
	mocks.work.mockRejectedValueOnce({ code: "INTERNAL_SERVER_ERROR" });
	await verifyAgain();
	expect(host.querySelector('[data-paused="true"]')?.textContent).toContain(
		"unsynced",
	);
	await verifyAgain();
	expect(host.querySelector('[data-paused="false"]')?.textContent).toContain(
		"unsynced",
	);
	mocks.work.mockRejectedValue({ code: "FORBIDDEN" });
	await verifyAgain();
	expect(host.querySelector("[data-attempt]")).toBeNull();
});
