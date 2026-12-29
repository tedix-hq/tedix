import {
	QueryClient,
	QueryObserver,
	type QueryKey,
	type QueryObserverOptions,
} from "@tanstack/react-query";
import type { LiveChangeNotice } from "@tedix/api-contract/schemas/dispatcher-health";
import { expect, it, vi } from "vite-plus/test";
import { installLiveQueryUpdates } from "./live-changes";
import { LIVE_QUERY_META } from "./live-meta";
import { osQuery } from "./os-query-options";
import {
	workItemDetailQueryOptions,
	workspaceOpenWorkQueryOptions,
} from "./query-options/work";
import { workspaceWorkProjectsQueryOptions } from "./query-options/workspaces";
import { workRetryDelay } from "./work-refresh";

const { stream } = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/api")>()),
	osSupervisorStream: stream,
}));

function mockNotices(initialChange = false) {
	let publish!: (notice: LiveChangeNotice) => void;
	stream.mockImplementation(
		async (_input, { signal }: { signal: AbortSignal }) =>
			new ReadableStream<LiveChangeNotice>({
				start(controller) {
					publish = (notice) => controller.enqueue(notice);
					publish("connected");
					if (initialChange) publish("changed");
					signal.addEventListener("abort", () => controller.close(), {
						once: true,
					});
				},
			}),
	);
	return (notice: LiveChangeNotice) => publish(notice);
}

it("coalesces Work notices without refreshing unrelated queries or a hidden tab", async () => {
	vi.useFakeTimers();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	const publish = mockNotices(true);
	const client = new QueryClient();
	const work = vi.fn(async () => ({}));
	const project = vi.fn(async () => ({}));
	const approval = vi.fn(async () => ({}));
	const observe = (queryKey: QueryKey, queryFn: typeof work) =>
		new QueryObserver(client, {
			queryKey,
			queryFn,
			meta: LIVE_QUERY_META,
		}).subscribe(() => {});
	const unsubscribe = [
		observe(osQuery.workItems.listAttemptProjection.key(), work),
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

it("refreshes the empty workspace's Inbox link, open tasks and task detail on Work notices", async () => {
	vi.useFakeTimers();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	const publish = mockNotices();
	const client = new QueryClient();
	type LiveRead = Pick<QueryObserverOptions, "queryKey" | "meta">;
	const links: LiveRead = workspaceWorkProjectsQueryOptions("workspace");
	const open: LiveRead = workspaceOpenWorkQueryOptions("inbox", 0);
	const detail: LiveRead = workItemDetailQueryOptions("first-task");
	let projectIds: string[] = [];
	let tasks: { id: string; disposition: string }[] = [];
	const readTasks = vi.fn(async () => tasks);
	let stopTasks: (() => void) | undefined;
	let stopDetail: (() => void) | undefined;
	const uninstall = installLiveQueryUpdates(client);
	const stopLinks = new QueryObserver(client, {
		...links,
		queryFn: async () => projectIds,
	}).subscribe(({ data }) => {
		if (!stopTasks && data?.includes("inbox")) {
			stopTasks = new QueryObserver(client, {
				...open,
				queryFn: readTasks,
			}).subscribe(() => {});
		}
	});

	try {
		await vi.advanceTimersByTimeAsync(1_000);
		expect(client.getQueryState(links.queryKey)?.data).toEqual([]);
		expect(readTasks).not.toHaveBeenCalled();

		projectIds = ["inbox"];
		tasks = [{ id: "first-task", disposition: "proposed" }];
		publish("changed");
		await vi.advanceTimersByTimeAsync(3_000);
		expect(client.getQueryState(open.queryKey)?.data).toEqual(tasks);

		stopDetail = new QueryObserver(client, {
			...detail,
			queryFn: async () => tasks[0],
		}).subscribe(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(client.getQueryState(detail.queryKey)?.data).toEqual(tasks[0]);

		tasks = [{ id: "first-task", disposition: "accepted" }];
		publish("changed");
		await vi.advanceTimersByTimeAsync(3_000);
		expect(client.getQueryState(open.queryKey)?.data).toEqual(tasks);
		expect(client.getQueryState(detail.queryKey)?.data).toEqual(tasks[0]);
		expect(readTasks).toHaveBeenCalledTimes(2);
	} finally {
		uninstall();
		stopLinks();
		stopTasks?.();
		stopDetail?.();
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
