import { stableProjectionRevision } from "@tedix/chat-transport/canonical-projection";
import { RpcCallError } from "@tedix/api-client/internal";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import type { RuntimeStreamReadOutput } from "@tedix/api-contract/schemas/runtime-submissions";
import { RpcTarget } from "capnweb";
import {
	CAPN_CONVERSATION_STREAM_ID,
	type CapnStreamCursor,
	type CapnSubscriber,
	type CapnSubscriptionApi,
} from "./contract";
import type { SessionCore } from "./session-core";

/** Long-poll `waitMs` passed to `readRunEvents` inside a subscription pump. */
export const SUBSCRIBE_POLL_WAIT_MS = 10_000;
/** Pause between pump turns when there is no active run or no new events. */
const SUBSCRIBE_IDLE_DELAY_MS = 1_000;
/** Pause after a failed pump turn before the same turn is retried. */
export const SUBSCRIBE_ERROR_DELAY_MS = 2_000;
/**
 * Consecutive non-transient poll failures tolerated before disposal. Transient
 * HTTP failures keep their cursors and retry with capped exponential backoff.
 */
const SUBSCRIBE_MAX_POLL_FAILURES = 5;
/**
 * Consecutive per-frame callback rejections tolerated before the SUBSCRIBER is
 * presumed gone. One rejection is not proof of a dead peer:
 * only a stub that keeps refusing delivery is.
 */
const SUBSCRIBE_MAX_CALLBACK_FAILURES = 3;

function isAccessDenied(error: unknown): boolean {
	return (
		error instanceof RpcCallError &&
		(error.status === 401 || error.status === 403)
	);
}

function isTransientReadFailure(error: unknown): boolean {
	return (
		error instanceof RpcCallError &&
		(error.status === 429 || error.status >= 500)
	);
}

function pollRetryDelay(failures: number): number {
	return Math.min(
		30_000,
		SUBSCRIBE_ERROR_DELAY_MS * 2 ** Math.min(failures - 1, 4),
	);
}

/**
 * The subscriber stub has refused {@link SUBSCRIBE_MAX_CALLBACK_FAILURES}
 * consecutive deliveries: the peer is gone for real, so the pump ends. Private
 * to this module — it never crosses the wire.
 */
class SubscriberGoneError extends Error {
	constructor(cause: unknown) {
		super("Subscriber stub refused delivery repeatedly", { cause });
		this.name = "SubscriberGoneError";
	}
}

/**
 * A live subscription: a server-side poll loop over `readRunEvents` pushing
 * frames to the client's callback stub. The RPC surface is `dispose()` and
 * `isDisposed()`; the loop also ends deterministically when the client
 * disposes the returned stub (capnweb invokes `[Symbol.dispose]` on the
 * target) or when the session root disposes.
 */
export class SubscriptionCap extends RpcTarget implements CapnSubscriptionApi {
	#core: SessionCore;
	#conversationId: string;
	#callback: CapnSubscriber | null;
	#cursor: CapnStreamCursor | null;
	#stopped = false;
	#started = false;

	constructor(
		core: SessionCore,
		conversationId: string,
		callback: CapnSubscriber,
		cursor: CapnStreamCursor | null,
	) {
		super();
		this.#core = core;
		this.#conversationId = conversationId;
		this.#callback = callback;
		this.#cursor = cursor;
	}

	/**
	 * Started by `ConversationCap.subscribe` AFTER the session registry has
	 * adopted this cap. Starting it in the constructor let a pump that ended
	 * before registration insert a dead cap nothing could ever remove, burning
	 * one of CAPN_MAX_LIVE_SUBSCRIPTIONS for the life of the session.
	 *
	 * IDEMPOTENT because it is peer-callable: every public member of an
	 * RpcTarget is a verb the client can invoke, and each call used to spawn
	 * an INDEPENDENT concurrent pump on the same cap. Neither server limit
	 * caught it — `CAPN_MAX_LIVE_SUBSCRIPTIONS` counts caps (still one) and pumps
	 * never take a rate-limit token — so one authorized socket could fan out
	 * arbitrarily many long-polls into apps/api.
	 */
	start(): void {
		if (this.#started || this.#stopped) return;
		this.#started = true;
		void this.#pump();
	}

	isDisposed(): boolean {
		return this.#stopped;
	}

	/** Explicit stop: ends the poll loop and releases the retained callback. */
	dispose(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#core.subscriptions.delete(this);
		const callback = this.#callback;
		this.#callback = null;
		callback?.[Symbol.dispose]?.();
	}

	[Symbol.dispose](): void {
		this.dispose();
	}

	/**
	 * Poll loop. Every active run gets its own in-flight long-poll, so one quiet
	 * run cannot hold back another run in the same conversation. Run-set refreshes
	 * also add every run created since the previous refresh, including a run that
	 * opened and closed between reads. Each run keeps its own durable offset.
	 *
	 * LIVENESS: the pump survives transient trouble instead of ending on it.
	 * Every failure mode used to fall through one catch into `dispose()`, and
	 * because there is no server→client "your subscription died" signal on this
	 * wire, the browser kept a healthy socket, kept reporting "open", and went
	 * permanently stale. So:
	 *
	 * - A rejected per-frame delivery is LOGGED AND SKIPPED. Only
	 *   {@link SUBSCRIBE_MAX_CALLBACK_FAILURES} consecutive rejections prove the
	 *   peer is gone. A skipped frame is not lost: the client only advances its
	 *   resume cursor for frames it actually received, so its liveness probe
	 *   sees the lag and the reconnect's snapshot re-serves the gap.
	 * - Failed poll turns retry the same cursor with capped backoff. Transient
	 *   HTTP failures never exhaust the subscription; other failures end it at
	 *   {@link SUBSCRIBE_MAX_POLL_FAILURES} consecutive turns.
	 *
	 * Each counter resets on the first success, so a long-lived subscription
	 * that hiccups hourly never accumulates its way to death. When the pump does
	 * end, the client's contract is unchanged: reacquire the capability and
	 * resubscribe from the last `nextOffset` it received — which its own
	 * watchdog (`capn-chat-machine.ts`) now enforces rather than assumes.
	 */
	async #pump(): Promise<void> {
		type PollResult =
			| { kind: "page"; runId: string; page: RuntimeStreamReadOutput }
			| { kind: "error"; runId: string; error: unknown };
		type RefreshResult =
			| { kind: "refresh"; runSet: HomeRunSet }
			| { kind: "refresh-error"; error: unknown };

		const seenRuns = new Set<string>();
		const offsets = new Map<string, number>();
		const polls = new Map<string, Promise<PollResult>>();
		let newestObservedRunId: string | null = null;
		const runPollFailures = new Map<string, number>();
		let refreshFailures = 0;
		let runSetRevision: string | null = null;
		let unchangedRefreshes = 0;
		let callbackFailures = 0;
		let refresh: Promise<RefreshResult> | null = null;

		const schedulePoll = (runId: string, delayMs = 0) => {
			if (polls.has(runId)) return;
			const offset = offsets.get(runId) ?? 0;
			polls.set(
				runId,
				(async (): Promise<PollResult> => {
					try {
						if (delayMs > 0) await this.#core.sleep(delayMs);
						if (this.#stopped || this.#core.disposed) {
							return { kind: "error", runId, error: new Error("disposed") };
						}
						const page =
							runId === CAPN_CONVERSATION_STREAM_ID
								? await this.#core.readConversationEventsPage(
										this.#conversationId,
										offset,
										SUBSCRIBE_POLL_WAIT_MS,
									)
								: await this.#core.readRunEventsPage(
										runId,
										offset,
										SUBSCRIBE_POLL_WAIT_MS,
									);
						return { kind: "page", runId, page };
					} catch (error) {
						return { kind: "error", runId, error };
					}
				})(),
			);
		};

		const addRun = (runId: string, offset = 0) => {
			if (seenRuns.has(runId)) return;
			seenRuns.add(runId);
			offsets.set(runId, offset);
			schedulePoll(runId);
		};

		const scheduleRefresh = (delayMs = 0) => {
			if (refresh !== null) return;
			refresh = (async (): Promise<RefreshResult> => {
				try {
					if (delayMs > 0) await this.#core.sleep(delayMs);
					if (this.#stopped || this.#core.disposed) {
						return { kind: "refresh-error", error: new Error("disposed") };
					}
					return {
						kind: "refresh",
						runSet: await this.#core.readRunSet(this.#conversationId),
					};
				} catch (error) {
					return { kind: "refresh-error", error };
				}
			})();
		};

		if (this.#cursor !== null) {
			for (const position of this.#cursor.runs ?? [this.#cursor]) {
				addRun(position.runId, position.offset);
			}
			addRun(this.#cursor.runId, this.#cursor.offset);
		}
		// The run-free lane follows the same durable-offset model as a run: a
		// resumed cursor position lands it here via addRun above; a cursor that
		// never saw it starts it from the ledger's start. `conversation.updated`
		// overlays (rename, pin, archive) and the delete tombstone ride this
		// lane — previously they had no stream consumer at all.
		addRun(CAPN_CONVERSATION_STREAM_ID);
		scheduleRefresh();
		try {
			while (!this.#stopped && !this.#core.disposed) {
				const pending: Array<Promise<PollResult | RefreshResult>> = [
					...polls.values(),
				];
				if (refresh !== null) pending.push(refresh);
				const result = await Promise.race(pending);
				if (this.#stopped || this.#core.disposed) return;

				if (result.kind === "refresh" || result.kind === "refresh-error") {
					refresh = null;
					if (result.kind === "refresh-error") {
						if (isAccessDenied(result.error)) throw result.error;
						refreshFailures += 1;
						if (
							refreshFailures >= SUBSCRIBE_MAX_POLL_FAILURES &&
							!isTransientReadFailure(result.error)
						)
							throw result.error;
						console.warn(
							`capnweb subscription poll failed (${refreshFailures}/${SUBSCRIBE_MAX_POLL_FAILURES}): ${(result.error as Error).message}`,
						);
						scheduleRefresh(pollRetryDelay(refreshFailures));
						continue;
					}

					const { runSet } = result;
					if (runSet.readStatus === "unavailable") {
						refreshFailures += 1;
						scheduleRefresh(pollRetryDelay(refreshFailures));
						continue;
					}
					refreshFailures = 0;
					const candidates: string[] = [];
					if (newestObservedRunId === null) {
						if (this.#cursor === null) {
							candidates.push(
								...(runSet.activeRunIds.length > 0
									? runSet.activeRunIds
									: runSet.runs.slice(0, 1).map((run) => run.id)),
							);
						} else {
							const cursorIndex = runSet.runs.findIndex(
								(run) => run.id === this.#cursor?.runId,
							);
							if (cursorIndex > 0) {
								candidates.push(
									...runSet.runs
										.slice(0, cursorIndex)
										.reverse()
										.map((run) => run.id),
								);
							}
						}
					} else {
						const frontierIndex = runSet.runs.findIndex(
							(run) => run.id === newestObservedRunId,
						);
						if (frontierIndex > 0) {
							candidates.push(
								...runSet.runs
									.slice(0, frontierIndex)
									.reverse()
									.map((run) => run.id),
							);
						}
					}
					candidates.push(...runSet.activeRunIds);
					for (const runId of candidates) addRun(runId);
					newestObservedRunId = runSet.runs[0]?.id ?? newestObservedRunId;
					const revision = stableProjectionRevision(runSet);
					unchangedRefreshes =
						revision === runSetRevision
							? Math.min(2, unchangedRefreshes + 1)
							: 0;
					runSetRevision = revision;
					const active = runSet.activeRunIds.length > 0;
					scheduleRefresh(
						Math.min(
							active ? 30_000 : 120_000,
							(active ? 15_000 : 60_000) * 2 ** unchangedRefreshes,
						),
					);
					continue;
				}

				polls.delete(result.runId);
				if (result.kind === "error") {
					if (isAccessDenied(result.error)) throw result.error;
					const failures = (runPollFailures.get(result.runId) ?? 0) + 1;
					runPollFailures.set(result.runId, failures);
					if (
						failures >= SUBSCRIBE_MAX_POLL_FAILURES &&
						!isTransientReadFailure(result.error)
					) {
						if (result.runId === CAPN_CONVERSATION_STREAM_ID) {
							// The conversation lane is supplementary: an API revision
							// without the verb (or a persistent read fault on it) must
							// not take down the run streams this subscription exists
							// for. Retire just the lane — the 15s list poll remains the
							// documented fallback for those markers.
							console.warn(
								`capnweb conversation-events lane retired after ${failures} consecutive failures: ${(result.error as Error).message}`,
							);
							continue;
						}
						throw result.error;
					}
					console.warn(
						`capnweb subscription poll failed (${failures}/${SUBSCRIBE_MAX_POLL_FAILURES}): ${(result.error as Error).message}`,
					);
					schedulePoll(result.runId, pollRetryDelay(failures));
					continue;
				}

				runPollFailures.delete(result.runId);
				const { page, runId } = result;
				for (const [index, event] of page.events.entries()) {
					const callback = this.#callback;
					if (callback === null) return;
					const frameOffset = page.stream.offset + index;
					try {
						// Awaited for backpressure.
						await callback({
							conversationId: this.#conversationId,
							runId,
							offset: frameOffset,
							nextOffset: frameOffset + 1,
							event,
						});
						callbackFailures = 0;
					} catch (error) {
						callbackFailures += 1;
						if (callbackFailures >= SUBSCRIBE_MAX_CALLBACK_FAILURES) {
							throw new SubscriberGoneError(error);
						}
						console.warn(
							`capnweb subscription delivery failed (${callbackFailures}/${SUBSCRIBE_MAX_CALLBACK_FAILURES}): ${(error as Error).message}`,
						);
					}
					if (this.#stopped || this.#core.disposed) return;
				}
				offsets.set(runId, page.stream.nextOffset);
				if (!page.stream.closed) {
					schedulePoll(
						runId,
						page.events.length === 0 ? SUBSCRIBE_IDLE_DELAY_MS : 0,
					);
				}
				scheduleRefresh(SUBSCRIBE_IDLE_DELAY_MS);
			}
		} catch (error) {
			console.error(
				`capnweb subscription pump ended: ${(error as Error).message}`,
			);
		} finally {
			this.dispose();
		}
	}
}
