import type { EventCallerCredential } from "./interaction-event-auth";
import { contentFreeMcpException, createMcpLogger } from "./log";
import {
	ACK_NOTIFICATION_METHOD,
	EVENTS_NOTIFICATION_METHOD,
	type EventStreamRequest,
	type EventStreamSubscription,
	sseComment,
	sseJson,
	subscriptionIdMeta,
} from "./subscription-matching";
import type { EventPollResult } from "./work-event-arguments";

const log = createMcpLogger("mcp.subscription.poller");

const KEEPALIVE_INTERVAL_MS = 15_000;
const EVENT_STREAM_POLL_INTERVAL_MS = 5_000;
const EVENT_STREAM_MAX_PAGES_PER_TICK = 5;
const EVENT_STREAM_MAX_FAILURES = 5;

type EventPoller = (
	caller: Omit<EventCallerCredential, "organizationId">,
	params: Record<string, unknown>,
) => Promise<EventPollResult>;

type ActiveEventSubscription = EventStreamSubscription & {
	failures: number;
	failed: boolean;
};

type ActiveEventStream = {
	id: string;
	input: EventStreamRequest;
	subscriptions: ActiveEventSubscription[];
	controller: ReadableStreamDefaultController<Uint8Array>;
	keepaliveTimer?: ReturnType<typeof setInterval>;
	pollTimer?: ReturnType<typeof setInterval>;
	polling: boolean;
	closed: boolean;
};

export class EventSubscriptionStreams {
	#eventStreams = new Map<string, ActiveEventStream>();

	constructor(private readonly pollEvent: EventPoller) {}

	/**
	 * `events/stream` push delivery: one SSE response carrying a
	 * `notifications/events` frame per ledger page. The stream polls the same
	 * feeds `events/poll` reads — `pollEvent` revalidates the caller's bearer,
	 * consent and scopes on every tick, so a revoked grant stops delivery —
	 * and pushes each page down the open response instead of waiting for the
	 * client to ask again. A null cursor starts from the current head; a cursor
	 * from `events/poll` resumes exactly after the last delivered event.
	 */
	open(input: EventStreamRequest, signal: AbortSignal): Response {
		const id = crypto.randomUUID();
		const stream = new ReadableStream<Uint8Array>({
			start: (controller) => {
				const active: ActiveEventStream = {
					id,
					input,
					subscriptions: input.subscriptions.map((subscription) => ({
						...subscription,
						failures: 0,
						failed: false,
					})),
					controller,
					polling: false,
					closed: false,
				};
				this.#eventStreams.set(id, active);
				this.enqueueEventStream(
					active,
					sseJson({
						jsonrpc: "2.0",
						method: ACK_NOTIFICATION_METHOD,
						params: {
							_meta: subscriptionIdMeta(input.requestId),
							notifications: {
								events: input.subscriptions.map((subscription) => ({
									name: subscription.name,
									arguments: subscription.arguments,
									cursor: subscription.cursor,
								})),
							},
						},
					}),
				);
				void this.pollEventStream(active);
				active.pollTimer = setInterval(
					() => void this.pollEventStream(active),
					EVENT_STREAM_POLL_INTERVAL_MS,
				);
				active.keepaliveTimer = setInterval(
					() => this.enqueueEventStream(active, sseComment()),
					KEEPALIVE_INTERVAL_MS,
				);
				signal.addEventListener(
					"abort",
					() => this.cleanupEventStream(active),
					{ once: true },
				);
			},
			cancel: () => {
				const active = this.#eventStreams.get(id);
				if (active) this.cleanupEventStream(active);
			},
		});

		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache, no-transform",
				"X-Accel-Buffering": "no",
				// Caller-resolved origin value; policy is decided upstream, not here.
				"Access-Control-Allow-Origin": input.corsOrigin,
			},
		});
	}

	private enqueueEventStream(
		active: ActiveEventStream,
		chunk: Uint8Array,
	): void {
		if (active.closed) return;
		try {
			active.controller.enqueue(chunk);
		} catch {
			this.cleanupEventStream(active);
		}
	}

	private cleanupEventStream(active: ActiveEventStream): void {
		if (active.closed) return;
		active.closed = true;
		if (active.keepaliveTimer) clearInterval(active.keepaliveTimer);
		if (active.pollTimer) clearInterval(active.pollTimer);
		this.#eventStreams.delete(active.id);
	}

	private closeEventStreamGracefully(active: ActiveEventStream): void {
		if (active.closed) return;
		this.enqueueEventStream(
			active,
			sseJson({
				jsonrpc: "2.0",
				id: active.input.requestId,
				result: {
					resultType: "complete",
					_meta: subscriptionIdMeta(active.input.requestId),
				},
			}),
		);
		this.cleanupEventStream(active);
		active.controller.close();
	}

	private async pollEventStream(active: ActiveEventStream): Promise<void> {
		if (active.closed || active.polling) return;
		active.polling = true;
		try {
			const caller = {
				authorization:
					active.input.authHeaders.authorization ??
					active.input.authHeaders.Authorization ??
					"",
				mcpUrl: active.input.mcpUrl,
			};
			for (const subscription of active.subscriptions) {
				if (active.closed) return;
				if (subscription.failed) continue;
				try {
					for (let page = 0; page < EVENT_STREAM_MAX_PAGES_PER_TICK; page++) {
						const result = await this.pollEvent(caller, {
							name: subscription.name,
							arguments: subscription.arguments,
							cursor: subscription.cursor,
						});
						subscription.cursor = result.cursor;
						subscription.failures = 0;
						if (result.events.length > 0) {
							this.enqueueEventStream(
								active,
								sseJson({
									jsonrpc: "2.0",
									method: EVENTS_NOTIFICATION_METHOD,
									params: {
										_meta: subscriptionIdMeta(active.input.requestId),
										subscription: {
											name: subscription.name,
											arguments: subscription.arguments,
										},
										events: result.events,
										cursor: result.cursor,
										hasMore: result.hasMore,
									},
								}),
							);
						}
						if (active.closed || !result.hasMore) break;
					}
				} catch (error) {
					subscription.failures += 1;
					log.warn("MCP event stream poll failed", {
						event: "mcp.subscription.event_poll_failed",
						outcome: "unavailable",
						error: contentFreeMcpException(error),
					});
					if (subscription.failures >= EVENT_STREAM_MAX_FAILURES)
						subscription.failed = true;
				}
			}
			if (
				active.subscriptions.length === 0 ||
				active.subscriptions.every((subscription) => subscription.failed)
			)
				this.closeEventStreamGracefully(active);
		} finally {
			active.polling = false;
		}
	}
}
