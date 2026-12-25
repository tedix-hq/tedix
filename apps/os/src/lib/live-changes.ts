/**
 * The one live change stream of this tab. The server pushes a small notice
 * when something in the organization changes, and each reader reads again
 * through its own access-checked request.
 *
 * The order is subscribe, then list: "connected" means the server holds the
 * subscription, and every reader reads again after it, so no change falls
 * between a read and the subscription. The same covers every reconnect and a
 * tab coming back into view.
 */
import type { LiveChangeNotice } from "@tedix/api-contract/schemas/dispatcher-health";
import { matchQuery, type QueryClient } from "@tanstack/react-query";
import { osSupervisorStream } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { isCoolingDown, rateLimitRetryDelay } from "@/lib/work-refresh";

export type LiveState = "connecting" | "live" | "reconnecting";

type Listener = {
	onNotice?: (notice: LiveChangeNotice) => void;
	onState?: (state: LiveState) => void;
};

/** The server ends a stream after ten minutes; give up a silent one after. */
const STREAM_TIMEOUT_MS = 11 * 60_000;
const MAX_RETRY_MS = 20_000;
/** A stream that ends sooner than this is failing: keep backing off. */
const SETTLED_STREAM_MS = 30_000;

const listeners = new Set<Listener>();
let state: LiveState = "connecting";
let stream: AbortController | undefined;
let reconnectAfter = 0;

function setState(next: LiveState) {
	state = next;
	for (const listener of listeners) listener.onState?.(next);
}

async function follow(signal: AbortSignal) {
	let retry = 1_000;
	while (!signal.aborted) {
		const wait = reconnectAfter - Date.now();
		if (wait > 0) await waitForReconnect(signal, wait);
		if (signal.aborted) return;
		let connectedAt: number | undefined;
		try {
			const notices = await osSupervisorStream(undefined, {
				signal: AbortSignal.any([
					signal,
					AbortSignal.timeout(STREAM_TIMEOUT_MS),
				]),
			});
			for await (const notice of notices) {
				if (signal.aborted) return;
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
		// Every reconnect reads everything again, so a stream that keeps
		// failing right after it opens must not restart every second.
		if (connectedAt && Date.now() - connectedAt >= SETTLED_STREAM_MS)
			retry = 1_000;
		setState("reconnecting");
		await waitForReconnect(signal, retry);
		retry = Math.min(MAX_RETRY_MS, retry * 2);
	}
}

function waitForReconnect(signal: AbortSignal, delay: number) {
	return new Promise<void>((resolve) => {
		const wake = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", wake);
			resolve();
		};
		const timer = setTimeout(wake, delay);
		signal.addEventListener("abort", wake, { once: true });
	});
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
 * organization does not make every screen read without pause.
 */
function throttledNotices(
	run: (notices: ReadonlySet<LiveChangeNotice>) => Promise<unknown>,
	gapMs: number,
) {
	let pending = new Set<LiveChangeNotice>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = false;
	let stopped = false;
	let startedAt = -Infinity;
	function arm() {
		if (timer || running || stopped || !pending.size) return;
		const gap = startedAt + gapMs - Date.now();
		timer = setTimeout(
			async () => {
				timer = undefined;
				const notices = pending;
				pending = new Set();
				// The next connection will catch up on everything missed while hidden.
				if (document.hidden) return;
				running = true;
				startedAt = Date.now();
				try {
					await run(notices);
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
			pending.add(notice);
			arm();
		},
		stop() {
			stopped = true;
			clearTimeout(timer);
		},
	};
}

/** Runs, their steps and revisions someone waits for; other reads are refreshed less often. */
const STEPS_GAP_MS = 3_000;
const STEP_NOTICES: ReadonlySet<LiveChangeNotice> = new Set([
	"steps",
	"runs",
	"revisions",
]);
const READS_GAP_MS = 30_000;
/** A screen change removes and adds readers; do not reconnect for that. */
const RELEASE_MS = 2_000;

const noticeKeys = {
	runners: () => [osQuery.dispatcherHealth.list.key()],
	steps: () => [osQuery.workItems.listAttemptSteps.key()],
	approvals: () => [osQuery.tediApprovals.key()],
	activity: () => [osQuery.osWorkspaces.workspaces.activity.key()],
	sessions: () => [
		osQuery.workAgentSessions.key(),
		osQuery.agentTurnTriage.key(),
	],
	runs: () => [osQuery.kernelRuntime.key(), osQuery.skills.key()],
	revisions: () => [osQuery.osWorkspaces.outputs.key()],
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

/**
 * Read every `meta.live` query again when the server says it may have changed.
 * The stream is open only while such a query is on screen.
 */
export function installLiveQueryUpdates(client: QueryClient): () => void {
	const cache = client.getQueryCache();
	const live = new Set<string>();
	let unsubscribe: (() => void) | undefined;
	let release: ReturnType<typeof setTimeout> | undefined;

	const refresh = (notices: ReadonlySet<LiveChangeNotice>) => {
		const reconnect = notices.has("connected");
		const workKeys =
			!reconnect && notices.has("changed") ? independentWorkKeys() : undefined;
		const keys = (Object.keys(noticeKeys) as (keyof typeof noticeKeys)[])
			.filter((topic) => notices.has(topic))
			.flatMap((topic) => noticeKeys[topic]());
		return client.invalidateQueries({
			predicate: (query) => {
				if (!live.has(query.queryHash) || isCoolingDown(query)) return false;
				const matches = (queryKey: typeof query.queryKey) =>
					matchQuery({ queryKey }, query);
				return (
					reconnect ||
					(workKeys !== undefined && !workKeys.some(matches)) ||
					keys.some(matches)
				);
			},
		});
	};
	const reads = throttledNotices(refresh, READS_GAP_MS);
	const steps = throttledNotices(refresh, STEPS_GAP_MS);

	function reconcile() {
		const watched = cache
			.getAll()
			.some((query) => live.has(query.queryHash) && query.isActive());
		if (watched) {
			clearTimeout(release);
			release = undefined;
			unsubscribe ??= subscribeLiveChanges({
				onNotice: (notice) =>
					(STEP_NOTICES.has(notice) ? steps : reads).add(notice),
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
		if (event.type === "removed") live.delete(event.query.queryHash);
		else if (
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
		steps.stop();
	};
}
