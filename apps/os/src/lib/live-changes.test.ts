import {
	QueryClient,
	QueryObserver,
	type QueryKey,
	type QueryObserverOptions,
} from "@tanstack/react-query";
import type {
	LiveChangeNotice,
	RecentLiveChanges,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { expect, it, vi } from "vite-plus/test";
import { installLiveQueryUpdates } from "./live-changes";
import { LIVE_QUERY_META } from "./live-meta";
import { osQuery } from "./os-query-options";
import {
	workItemAttemptsQueryOptions,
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

it("refreshes the Inbox link, open tasks, task detail and retry result on Work notices", async () => {
	vi.useFakeTimers();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	const publish = mockNotices();
	const client = new QueryClient();
	type LiveRead = Pick<QueryObserverOptions, "queryKey" | "meta">;
	const links: LiveRead = workspaceWorkProjectsQueryOptions("workspace");
	const open: LiveRead = workspaceOpenWorkQueryOptions(
		{ projectId: "inbox" },
		0,
	);
	const detail: LiveRead = workItemDetailQueryOptions("first-task");
	const attempts: LiveRead = workItemAttemptsQueryOptions("first-task");
	type Run = { outcome: string | null; summary: string | null };
	const previousRun = { outcome: "failed", summary: "Insufficient credits." };
	let runs: Run[] = [{ outcome: null, summary: null }, previousRun];
	let projectIds: string[] = [];
	let tasks: { id: string; disposition: string }[] = [];
	const readTasks = vi.fn(async () => tasks);
	let stopTasks: (() => void) | undefined;
	let stopDetail: (() => void) | undefined;
	let stopAttempts: (() => void) | undefined;
	let stopUnread: (() => void) | undefined;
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
		stopAttempts = new QueryObserver(client, {
			...attempts,
			queryFn: async () => runs,
		}).subscribe(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(client.getQueryState(detail.queryKey)?.data).toEqual(tasks[0]);

		tasks = [{ id: "first-task", disposition: "accepted" }];
		publish("changed");
		await vi.advanceTimersByTimeAsync(3_000);
		expect(client.getQueryState(open.queryKey)?.data).toEqual(tasks);
		expect(client.getQueryState(detail.queryKey)?.data).toEqual(tasks[0]);
		expect(readTasks).toHaveBeenCalledTimes(2);

		// Nothing on screen reads steps, so this must not hold up the answer.
		publish("steps");
		await vi.advanceTimersByTimeAsync(3_000);
		tasks = [{ id: "first-task", disposition: "completed" }];
		const finalRun = {
			outcome: "succeeded",
			summary: "The picnic fits the budget.",
		};
		runs = [finalRun, previousRun];
		publish("changed");
		await vi.advanceTimersByTimeAsync(700);
		expect(client.getQueryState(detail.queryKey)?.data).toEqual(tasks[0]);
		expect(client.getQueryState(attempts.queryKey)?.data).toEqual([
			finalRun,
			previousRun,
		]);

		// Neither must a read of the unread counts.
		stopUnread = new QueryObserver(client, {
			queryKey: osQuery.workspaceUnread.recentChats.key(),
			queryFn: async () => [],
			meta: LIVE_QUERY_META,
		}).subscribe(() => {});
		await vi.advanceTimersByTimeAsync(3_000);
		publish("unread");
		await vi.advanceTimersByTimeAsync(700);
		tasks = [{ id: "first-task", disposition: "accepted" }];
		publish("changed");
		await vi.advanceTimersByTimeAsync(700);
		expect(client.getQueryState(detail.queryKey)?.data).toEqual(tasks[0]);
	} finally {
		uninstall();
		stopLinks();
		stopTasks?.();
		stopDetail?.();
		stopAttempts?.();
		stopUnread?.();
		client.clear();
		hidden.mockRestore();
		vi.useRealTimers();
	}
});

it("reads again after a change announced while the first read is on its way", async () => {
	vi.useFakeTimers();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	const publish = mockNotices();
	const client = new QueryClient();
	let stored = "first";
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const read = vi.fn(async () => {
		const answer = stored;
		await held;
		return answer;
	});
	const queryKey = osQuery.workItems.listAttemptProjection.key();
	const uninstall = installLiveQueryUpdates(client);
	const stop = new QueryObserver(client, {
		queryKey,
		queryFn: read,
		meta: LIVE_QUERY_META,
	}).subscribe(() => {});
	try {
		await vi.advanceTimersByTimeAsync(1_000);
		stored = "second";
		publish("changed");
		await vi.advanceTimersByTimeAsync(30_000);
		release();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(client.getQueryData(queryKey)).toBe("second");
	} finally {
		uninstall();
		stop();
		client.clear();
		hidden.mockRestore();
		vi.useRealTimers();
	}
});

it("loads a page the server could not answer once it is back", async () => {
	vi.useFakeTimers();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	mockNotices();
	const client = new QueryClient();
	const proxyError = Object.assign(new Error("<html>503</html>"), {
		name: "MalformedResponseError",
	});
	const refused = Object.assign(new Error("No"), { code: "FORBIDDEN" });
	const away = vi.fn().mockRejectedValueOnce(proxyError).mockResolvedValue([]);
	const denied = vi.fn().mockRejectedValue(refused);
	// Neither read follows live changes by itself.
	const observe = (queryKey: QueryKey, queryFn: typeof away) =>
		new QueryObserver(client, { queryKey, queryFn, retry: false }).subscribe(
			() => {},
		);
	const unsubscribe = [
		observe(osQuery.skills.key(), away),
		observe(osQuery.projects.list.key(), denied),
		new QueryObserver(client, {
			queryKey: osQuery.workspaceUnread.summary.key(),
			queryFn: async () => ({}),
			meta: LIVE_QUERY_META,
		}).subscribe(() => {}),
	];
	const uninstall = installLiveQueryUpdates(client);
	try {
		await vi.advanceTimersByTimeAsync(2_000);
		expect(away).toHaveBeenCalledTimes(2);
		expect(denied).toHaveBeenCalledTimes(1);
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

it("reads again only what changed between the first read and the connection", async () => {
	// Past the changes the tests above announced.
	vi.useFakeTimers({ now: Date.now() + 3_600_000 });
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	let recent: RecentLiveChanges | undefined;
	stream.mockImplementation(
		async (_input, { signal }: { signal: AbortSignal }) =>
			new ReadableStream<LiveChangeNotice | RecentLiveChanges>({
				async start(controller) {
					// The page reads, then the stream takes a second to connect.
					await new Promise((resolve) => setTimeout(resolve, 1_000));
					if (recent) controller.enqueue(recent);
					controller.enqueue("connected");
					signal.addEventListener("abort", () => controller.close(), {
						once: true,
					});
				},
			}),
	);
	const open = async (changes: RecentLiveChanges | undefined) => {
		recent = changes;
		const client = new QueryClient();
		const reads = { work: 0, approvals: 0, workspaces: 0 };
		const observe = (queryKey: QueryKey, name: keyof typeof reads) =>
			new QueryObserver(client, {
				queryKey,
				queryFn: async () => ++reads[name],
				meta: LIVE_QUERY_META,
			}).subscribe(() => {});
		const uninstall = installLiveQueryUpdates(client);
		const stops = [
			observe(osQuery.workItems.listAttemptProjection.key(), "work"),
			observe(osQuery.tediApprovals.list.key(), "approvals"),
			observe(osQuery.osWorkspaces.workspaces.list.key(), "workspaces"),
		];
		await vi.advanceTimersByTimeAsync(5_000);
		uninstall();
		for (const stop of stops) stop();
		client.clear();
		return reads;
	};
	try {
		const quiet = { coveredMs: 60_000, changes: [] };
		expect(await open(quiet)).toEqual({ work: 1, approvals: 1, workspaces: 1 });
		const change = (ageMs: number) => ({
			coveredMs: 60_000,
			changes: [{ notice: "changed" as const, ageMs }],
		});
		// Someone changed a task after the page read it.
		expect(await open(change(400))).toEqual({
			work: 2,
			approvals: 1,
			workspaces: 1,
		});
		expect((await open(change(4_000))).work).toBe(1);
		// Without a full account of that time, everything is read again.
		const all = { work: 2, approvals: 2, workspaces: 2 };
		expect(await open({ coveredMs: 500, changes: [] })).toEqual(all);
		expect(await open(undefined)).toEqual(all);
	} finally {
		hidden.mockRestore();
		vi.useRealTimers();
	}
});
