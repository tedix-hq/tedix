/**
 * The one live change stream of this tab. The server pushes a small notice
 * when something in the organization changes, and each reader reads again
 * through its own access-checked request.
 *
 * "connected" means the server holds the subscription. Just before it, the
 * server says what changed in the last two minutes. A reader whose data is
 * older than such a change, or than those two minutes, reads again, so no
 * change falls between a read and the subscription. The same covers every
 * reconnect and a tab coming back into view.
 */
import type {
	LiveChangeNotice,
	RecentLiveChanges,
} from "@tedix/api-contract/schemas/dispatcher-health";
import {
	matchQuery,
	type Query,
	type QueryClient,
} from "@tanstack/react-query";
import { osSupervisorStream } from "@/lib/api";
import { readEventStream, waitToReconnect } from "@/lib/event-stream";
import { POSTED_TASKS } from "@/lib/live-meta";
import { isNoAnswerError, orpcErrorCode } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { isCoolingDown, rateLimitRetryDelay } from "@/lib/work-refresh";

export type LiveState = "connecting" | "live" | "reconnecting";

type Listener = {
	onNotice?: (notice: LiveChangeNotice) => void;
	onState?: (state: LiveState) => void;
};

const MAX_RETRY_MS = 20_000;
/** Nobody is looking at a hidden window, and each reconnect reads again. */
const HIDDEN_MAX_RETRY_MS = 5 * 60_000;
/** A stream that ends sooner than this is failing: keep backing off. */
const SETTLED_STREAM_MS = 30_000;

const listeners = new Set<Listener>();
let state: LiveState = "connecting";
let stream: AbortController | undefined;
let reconnectAfter = 0;
/** Every change since this moment is in `changedAt`. */
let coveredFrom: number | undefined;
const changedAt = new Map<LiveChangeNotice, number>();

/** What changed since `time`, or undefined when that is not known. */
function changesSince(time: number): Set<LiveChangeNotice> | undefined {
	if (coveredFrom === undefined || time < coveredFrom) return undefined;
	return new Set(
		[...changedAt].filter(([, at]) => at >= time).map(([notice]) => notice),
	);
}

function remember({ coveredMs, changes }: RecentLiveChanges) {
	const now = Date.now();
	coveredFrom = now - coveredMs;
	for (const { notice, ageMs } of changes)
		changedAt.set(notice, Math.max(changedAt.get(notice) ?? 0, now - ageMs));
}

function setState(next: LiveState) {
	state = next;
	for (const listener of listeners) listener.onState?.(next);
}

async function follow(signal: AbortSignal) {
	let retry = 1_000;
	while (!signal.aborted) {
		const wait = reconnectAfter - Date.now();
		if (wait > 0) await waitToReconnect(signal, wait, { wakeOnline: false });
		if (signal.aborted) return;
		let connectedAt: number | undefined;
		let recentKnown = false;
		try {
			for await (const notice of readEventStream(
				(streamSignal) =>
					osSupervisorStream(undefined, { signal: streamSignal }),
				signal,
			)) {
				if (typeof notice === "object") {
					remember(notice);
					recentKnown = true;
					continue;
				}
				if (notice === "connected") {
					if (!recentKnown) coveredFrom = undefined;
				} else if (notice !== "heartbeat") changedAt.set(notice, Date.now());
				connectedAt ??= Date.now();
				if (state !== "live") setState("live");
				if (notice !== "heartbeat")
					for (const listener of listeners) listener.onNotice?.(notice);
			}
		} catch (error) {
			// The last fetched data remains visible while reconnecting.
			const delay = rateLimitRetryDelay(error);
			if (delay !== undefined) reconnectAfter = Date.now() + delay;
		}
		if (signal.aborted) return;
		// A reconnect can read everything again, so a stream that keeps
		// failing right after it opens must not restart every second.
		if (connectedAt && Date.now() - connectedAt >= SETTLED_STREAM_MS)
			retry = 1_000;
		setState("reconnecting");
		await waitToReconnect(signal, retry);
		retry = Math.min(MAX_RETRY_MS, retry * 2);
	}
}

/**
 * Follow approval requests in a window that is hidden, where the shared stream
 * is closed. The server leaves out every other change. `onChange` also runs on
 * each connection, which covers what happened before it.
 */
export function followHiddenApprovals(onChange: () => void): () => void {
	const stop = new AbortController();
	const { signal } = stop;
	void (async () => {
		let retry = 1_000;
		while (!signal.aborted) {
			const openedAt = Date.now();
			let delay: number | undefined;
			try {
				for await (const notice of readEventStream(
					(streamSignal) =>
						osSupervisorStream({ only: "approvals" }, { signal: streamSignal }),
					signal,
				))
					if (notice === "connected" || notice === "approvals") onChange();
			} catch (error) {
				delay = rateLimitRetryDelay(error);
			}
			if (Date.now() - openedAt >= SETTLED_STREAM_MS) retry = 1_000;
			await waitToReconnect(signal, delay ?? retry, {
				wakeOnline: delay === undefined,
			});
			retry = Math.min(HIDDEN_MAX_RETRY_MS, retry * 2);
		}
	})();
	return () => stop.abort();
}

/** Hold the stream only while someone listens and the tab is on screen. */
function sync() {
	const wanted = listeners.size > 0 && !document.hidden;
	if (wanted === Boolean(stream)) return;
	if (wanted) {
		stream = new AbortController();
		void follow(stream.signal);
		return;
	}
	stream?.abort();
	stream = undefined;
	state = "connecting";
}

export function subscribeLiveChanges(listener: Listener): () => void {
	if (!listeners.size) document.addEventListener("visibilitychange", sync);
	listeners.add(listener);
	listener.onState?.(state);
	// Joining an open stream: the subscription already exists, so read now.
	if (state === "live" && !document.hidden) listener.onNotice?.("connected");
	sync();
	return () => {
		listeners.delete(listener);
		if (!listeners.size) document.removeEventListener("visibilitychange", sync);
		sync();
	};
}

/**
 * Collect notices and run at most one read at a time, `gapMs` apart, so a busy
 * organization does not make every screen read without pause. A run that
 * answers false read nothing, so the next one need not wait for it. The
 * `awaited` notice waits only for the last run that read it, not for others.
 */
export function throttledNotices(
	run: (notices: ReadonlySet<LiveChangeNotice>) => Promise<unknown>,
	gapMs: number,
	awaited?: LiveChangeNotice,
) {
	let pending = new Set<LiveChangeNotice>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = false;
	let stopped = false;
	let startedAt = -Infinity;
	let awaitedAt = -Infinity;
	const covers = (notices: ReadonlySet<LiveChangeNotice>) =>
		awaited !== undefined && notices.has(awaited);
	function arm() {
		if (timer || running || stopped || !pending.size) return;
		const since = covers(pending) ? awaitedAt : startedAt;
		const gap = since + gapMs - Date.now();
		timer = setTimeout(
			async () => {
				timer = undefined;
				const notices = pending;
				pending = new Set();
				// The next connection will catch up on everything missed while hidden.
				if (document.hidden) return;
				running = true;
				const previous = [startedAt, awaitedAt] as const;
				startedAt = Date.now();
				if (covers(notices) || notices.has("connected")) awaitedAt = startedAt;
				try {
					if ((await run(notices)) === false) [startedAt, awaitedAt] = previous;
				} finally {
					running = false;
					arm();
				}
			},
			Math.max(600, gap),
		);
	}
	return {
		add(notice: LiveChangeNotice) {
			// It may be due before the read that is already planned.
			if (notice === awaited && !pending.has(notice)) {
				clearTimeout(timer);
				timer = undefined;
			}
			pending.add(notice);
			arm();
		},
		/** Everything was just read another way: wait a full gap from now. */
		postpone() {
			startedAt = Date.now();
			clearTimeout(timer);
			timer = undefined;
			arm();
		},
		stop() {
			stopped = true;
			clearTimeout(timer);
		},
	};
}

/** What someone waits for: runs, their steps and revisions, replies, approvals and the catch-up after a reconnect. */
const AWAITED_GAP_MS = 3_000;
const AWAITED_NOTICES: ReadonlySet<LiveChangeNotice> = new Set([
	"connected",
	"steps",
	"runs",
	"revisions",
	"access",
	"unread",
	"approvals",
]);
/** Other reads are refreshed less often. */
const READS_GAP_MS = 30_000;
/** A screen change removes and adds readers; do not reconnect for that. */
const RELEASE_MS = 2_000;

const noticeKeys = {
	runners: () => [osQuery.dispatcherHealth.list.key()],
	steps: () => [osQuery.workItems.listAttemptSteps.key()],
	approvals: () => [
		osQuery.tediApprovals.key(),
		osQuery.rules.listPendingApprovals.key(),
	],
	activity: () => [
		osQuery.osWorkspaces.workspaces.activity.key(),
		osQuery.osWorkspaces.workspaces.readBrief.key(),
	],
	sessions: () => [
		osQuery.workAgentSessions.key(),
		osQuery.agentTurnTriage.key(),
	],
	runs: () => [
		osQuery.kernelRuntime.key(),
		osQuery.skills.key(),
		osQuery.calendarCoordinator.status.key(),
	],
	revisions: () => [osQuery.osWorkspaces.outputs.key()],
	access: () => [
		osQuery.osWorkspaces.outputs.library.key(),
		osQuery.osWorkspaces.workspaces.list.key(),
		osQuery.osShares.shares.received.key(),
	],
	unread: () => [osQuery.workspaceUnread.key()],
};

// A Work write can affect queues, rollups and dependent items. These reads
// have separate notices or have no dependency on Work; they still catch up
// after reconnect and are invalidated by their own mutations.
const independentWorkKeys = () => [
	...Object.values(noticeKeys).flatMap((keys) => keys()),
	osQuery.projects.get.key(),
	osQuery.osWorkspaces.workspaces.list.key(),
	osQuery.osWorkspaces.gadgets.workApps.key(),
	osQuery.learningFeedback.key(),
];

// The open panel waits for the Inbox link and its first task; an open detail
// or posted task waits for its state and answer. These use the shorter gap.
const visibleWorkKeys = () => [
	osQuery.osWorkspaces.work.listProjects.key(),
	osQuery.workItems.list.key({ input: { openOnly: true } }),
	osQuery.workItems.list.key({ input: { awaitingApprovalBy: "me" } }),
	osQuery.workItems.list.key({ input: POSTED_TASKS }),
	osQuery.workItems.listAttempts.key({ input: { limit: 1 } }),
	osQuery.workItems.getById.key(),
	osQuery.workspaceUnread.summary.key(),
	osQuery.workspaceUnread.list.key(),
];

/**
 * Read every `meta.live` query again when the server says it may have changed.
 * The stream is open only while such a query is on screen.
 */
export function installLiveQueryUpdates(client: QueryClient): () => void {
	const cache = client.getQueryCache();
	const live = new Set<string>();
	/** When each query's latest read began; a failed read leaves old data. */
	const readAt = new Map<string, number>();
	let unsubscribe: (() => void) | undefined;
	let release: ReturnType<typeof setTimeout> | undefined;

	/** Could this query have missed a change made before the stream connected? */
	const mayHaveMissed = (query: Query) => {
		const { dataUpdatedAt } = query.state;
		// Reads of the page's own loaders began before this was installed.
		const began =
			readAt.get(query.queryHash) ??
			(dataUpdatedAt >= performance.timeOrigin ? performance.timeOrigin : 0);
		const changes = changesSince(began);
		if (!changes) return true;
		const matches = (queryKey: typeof query.queryKey) =>
			matchQuery({ queryKey }, query);
		const topics = Object.keys(noticeKeys) as (keyof typeof noticeKeys)[];
		const named = topics.filter((topic) => noticeKeys[topic]().some(matches));
		if (named.some((topic) => changes.has(topic))) return true;
		if (!independentWorkKeys().some(matches)) return changes.has("changed");
		// No notice names this read: only its age can say it is old.
		return !named.length && Date.now() - began > READS_GAP_MS;
	};

	const refresh = async (
		notices: ReadonlySet<LiveChangeNotice>,
		awaited: boolean,
	) => {
		const reconnect = notices.has("connected");
		const workChanged = !reconnect && notices.has("changed");
		const visibleKeys = workChanged ? visibleWorkKeys() : [];
		const independentKeys =
			workChanged && !awaited ? independentWorkKeys() : [];
		const keys = (Object.keys(noticeKeys) as (keyof typeof noticeKeys)[])
			.filter((topic) => notices.has(topic))
			.flatMap((topic) => noticeKeys[topic]());
		const shouldRefresh = (query: Query) => {
			if (isCoolingDown(query)) return false;
			// The server is back: a page it could not answer loads by itself.
			const { error } = query.state;
			if (
				reconnect &&
				(isNoAnswerError(error) ||
					orpcErrorCode(error) === "SERVICE_UNAVAILABLE")
			)
				return true;
			if (!live.has(query.queryHash)) return false;
			const matches = (queryKey: typeof query.queryKey) =>
				matchQuery({ queryKey }, query);
			return (
				(reconnect && mayHaveMissed(query)) ||
				(workChanged &&
					(awaited
						? visibleKeys.some(matches)
						: !visibleKeys.some(matches) && !independentKeys.some(matches))) ||
				keys.some(matches)
			);
		};
		const attentionKey = osQuery.workAgentSessions.attention.key();
		const reading = cache
			.getAll()
			.some((query) => query.isActive() && shouldRefresh(query));
		const attention = (query: Query) =>
			matchQuery({ queryKey: attentionKey }, query);
		// A first read, and any attention read, is joined rather than started
		// again. It began before this change, so read once more after it.
		const joined = new Set(
			cache
				.getAll()
				.filter(
					(query) =>
						query.state.fetchStatus === "fetching" &&
						(query.state.data === undefined || attention(query)) &&
						shouldRefresh(query),
				),
		);
		const invalidate = (matches: (query: Query) => boolean) =>
			Promise.all([
				client.invalidateQueries({
					predicate: (query) => matches(query) && !attention(query),
				}),
				client.invalidateQueries(
					{ queryKey: attentionKey, predicate: matches },
					{ cancelRefetch: false },
				),
			]);
		await invalidate(shouldRefresh);
		if (joined.size) await invalidate((query) => joined.has(query));
		return reading;
	};
	const reads = throttledNotices(
		(notices) => refresh(notices, false),
		READS_GAP_MS,
	);
	const awaited = throttledNotices(
		(notices) => {
			// The catch-up after connecting covers every change so far.
			if (notices.has("connected")) reads.postpone();
			return refresh(notices, true);
		},
		AWAITED_GAP_MS,
		"changed",
	);

	function reconcile() {
		const watched = cache
			.getAll()
			.some((query) => live.has(query.queryHash) && query.isActive());
		if (watched) {
			clearTimeout(release);
			release = undefined;
			unsubscribe ??= subscribeLiveChanges({
				onNotice: (notice) => {
					if (notice === "changed" || AWAITED_NOTICES.has(notice)) {
						awaited.add(notice);
					}
					if (!AWAITED_NOTICES.has(notice)) reads.add(notice);
				},
			});
		} else if (unsubscribe && !release) {
			release = setTimeout(() => {
				release = undefined;
				unsubscribe?.();
				unsubscribe = undefined;
			}, RELEASE_MS);
		}
	}

	for (const query of cache.getAll())
		if (query.meta?.live) live.add(query.queryHash);
	const stopWatching = cache.subscribe((event) => {
		const { queryHash } = event.query;
		if (event.type === "updated") {
			if (event.action.type === "fetch") readAt.set(queryHash, Date.now());
			else if (
				event.action.type === "error" ||
				event.action.type === "setState"
			)
				readAt.set(queryHash, 0);
			return;
		}
		if (event.type === "removed") {
			live.delete(queryHash);
			readAt.delete(queryHash);
		} else if (
			(event.type === "observerAdded" ||
				event.type === "observerOptionsUpdated") &&
			(event.observer.options.meta?.live || live.has(event.query.queryHash))
		) {
			if (event.observer.options.meta?.live) live.add(event.query.queryHash);
		} else if (event.type !== "observerRemoved") return;
		reconcile();
	});
	reconcile();

	return () => {
		stopWatching();
		clearTimeout(release);
		unsubscribe?.();
		reads.stop();
		awaited.stop();
	};
}
