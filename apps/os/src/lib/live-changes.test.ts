import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { LiveChangeNotice } from "@tedix/api-contract/schemas/dispatcher-health";
import { expect, it, vi } from "vite-plus/test";
import { installLiveQueryUpdates } from "./live-changes";
import { LIVE_QUERY_META } from "./live-meta";
import { osQuery } from "./os-query-options";
import { workRetryDelay } from "./work-refresh";

const { stream } = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/api")>()),
	osSupervisorStream: stream,
}));

it("coalesces Work notices without refreshing unrelated queries or a hidden tab", async () => {
	vi.useFakeTimers();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	let publish!: (notice: LiveChangeNotice) => void;
	stream.mockImplementation(
		async (_input, { signal }: { signal: AbortSignal }) =>
			new ReadableStream<LiveChangeNotice>({
				start(controller) {
					publish = (notice) => controller.enqueue(notice);
					publish("connected");
					publish("changed");
					signal.addEventListener("abort", () => controller.close(), {
						once: true,
					});
				},
			}),
	);
	const client = new QueryClient();
	const work = vi.fn(async () => ({}));
	const project = vi.fn(async () => ({}));
	const approval = vi.fn(async () => ({}));
	const observe = (
		queryKey: ReturnType<typeof osQuery.workItems.getById.key>,
		queryFn: typeof work,
	) =>
		new QueryObserver(client, {
			queryKey,
			queryFn,
			meta: LIVE_QUERY_META,
		}).subscribe(() => {});
	const unsubscribe = [
		observe(osQuery.workItems.getById.key({ input: { id: "work" } }), work),
		observe(osQuery.projects.get.key({ input: { id: "project" } }), project),
		observe(osQuery.tediApprovals.list.key(), approval),
	];
	const uninstall = installLiveQueryUpdates(client);
	try {
		await vi.advanceTimersByTimeAsync(1_000);
		expect(work).toHaveBeenCalledTimes(2);
		expect(project).toHaveBeenCalledTimes(2);
		expect(approval).toHaveBeenCalledTimes(2);

		for (let second = 0; second < 30; second++) {
			publish("changed");
			await vi.advanceTimersByTimeAsync(1_000);
		}
		expect(work).toHaveBeenCalledTimes(3);
		expect(project).toHaveBeenCalledTimes(2);
		expect(approval).toHaveBeenCalledTimes(2);

		publish("approvals");
		await vi.advanceTimersByTimeAsync(30_000);
		// The read at the end of the burst covered it; the approval adds none.
		expect(work).toHaveBeenCalledTimes(3);
		expect(approval).toHaveBeenCalledTimes(3);

		publish("changed");
		await vi.advanceTimersByTimeAsync(100);
		hidden.mockReturnValue(true);
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(work).toHaveBeenCalledTimes(3);
		expect(stream).toHaveBeenCalledTimes(1);

		hidden.mockReturnValue(false);
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(work).toHaveBeenCalledTimes(4);
		expect(project).toHaveBeenCalledTimes(3);
	} finally {
		uninstall();
		for (const stop of unsubscribe) stop();
		client.clear();
		hidden.mockRestore();
		vi.useRealTimers();
	}
});

it("waits a full rate limit window before retrying a refused read", () => {
	expect(
		workRetryDelay(0, { code: "TOO_MANY_REQUESTS" }),
	).toBeGreaterThanOrEqual(60_000);
	expect(workRetryDelay(0, { status: 429 })).toBeGreaterThanOrEqual(60_000);
});
