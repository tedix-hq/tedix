import { isRecord } from "@tedix/api-contract/utils/is-record";
import { sleep } from "@tedix/worker-kit/sleep";

const MIN_POLL_MS = 5_000;
const DEFAULT_POLL_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const MAX_PAGES_PER_TICK = 5;
const MAX_STREAM_FAILURES = 5;

export interface EventPollClient {
	readHomeConversationTitle?(
		conversationId: string,
	): Promise<string | undefined>;
	rawRequest(
		method: string,
		params: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<unknown>;
	/**
	 * Open an `events/stream` push stream for the same subscriptions a poll
	 * loop would read. Returns null when the gateway does not offer stream
	 * delivery; callers keep polling in that case.
	 */
	openEventStream?(
		subscriptions: ChannelSubscription[],
		options?: { signal?: AbortSignal },
	): Promise<AsyncIterable<EventStreamFrame> | null>;
}

export interface ChannelEvent {
	title?: string;
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
}

export interface ChannelSubscription {
	name: string;
	arguments: Record<string, string>;
	cursor: string | null;
}

/** One `notifications/events` frame an `events/stream` response pushes. */
export interface EventStreamFrame {
	subscription: { name: string; arguments: Record<string, string> };
	events: ChannelEvent[];
	cursor: string;
	hasMore: boolean;
}

function pollPage(result: unknown): {
	events: ChannelEvent[];
	cursor: string;
	hasMore: boolean;
	nextPollMs: number;
} {
	if (!isRecord(result) || typeof result.cursor !== "string")
		throw new Error("events/poll returned no cursor");
	const events = Array.isArray(result.events)
		? result.events.flatMap((event): ChannelEvent[] =>
				isRecord(event) &&
				typeof event.eventId === "string" &&
				typeof event.name === "string" &&
				isRecord(event.data)
					? [
							{
								eventId: event.eventId,
								name: event.name,
								timestamp: String(event.timestamp ?? ""),
								data: event.data,
							},
						]
					: [],
			)
		: [];
	return {
		events,
		cursor: result.cursor,
		hasMore: result.hasMore === true,
		nextPollMs:
			typeof result.nextPollMs === "number" && result.nextPollMs > 0
				? Math.min(result.nextPollMs, MAX_BACKOFF_MS)
				: DEFAULT_POLL_MS,
	};
}

/** Parse the params of one `notifications/events` stream frame. */
export function eventStreamFrame(
	params: Record<string, unknown>,
): EventStreamFrame | null {
	const subscription = isRecord(params.subscription)
		? params.subscription
		: undefined;
	if (
		!subscription ||
		typeof subscription.name !== "string" ||
		!isRecord(subscription.arguments) ||
		typeof params.cursor !== "string" ||
		!Array.isArray(params.events)
	)
		return null;
	const args = Object.fromEntries(
		Object.entries(subscription.arguments).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
	const events = params.events.flatMap((event): ChannelEvent[] =>
		isRecord(event) &&
		typeof event.eventId === "string" &&
		typeof event.name === "string" &&
		isRecord(event.data)
			? [
					{
						eventId: event.eventId,
						name: event.name,
						timestamp: String(event.timestamp ?? ""),
						data: event.data,
					},
				]
			: [],
	);
	return {
		subscription: { name: subscription.name, arguments: args },
		events,
		cursor: params.cursor,
		hasMore: params.hasMore === true,
	};
}

/**
 * Drop already-delivered events, enrich Home finishes with a title, and bound
 * the dedupe set. Shared by the poll loop and pushed stream frames.
 */
async function collectNewEvents(
	client: EventPollClient,
	seen: Set<string>,
	events: ChannelEvent[],
): Promise<ChannelEvent[]> {
	const fresh: ChannelEvent[] = [];
	for (const event of events) {
		if (seen.has(event.eventId)) continue;
		seen.add(event.eventId);
		if (
			event.name === "home.run.finished" &&
			client.readHomeConversationTitle &&
			typeof event.data.conversation_id === "string"
		)
			event.title = await client
				.readHomeConversationTitle(event.data.conversation_id)
				.catch(() => undefined);
		fresh.push(event);
	}
	if (seen.size > 5_000) {
		const keep = [...seen].slice(-2_500);
		seen.clear();
		for (const id of keep) seen.add(id);
	}
	return fresh.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/**
 * Poll every subscription once (draining `hasMore` up to a bound) and return
 * new events in order plus the shortest next interval the server asked for.
 * A failed subscription leaves the events from successful pages deliverable.
 */
export async function pollOnce(
	client: EventPollClient,
	subscriptions: ChannelSubscription[],
	seen: Set<string>,
	signal?: AbortSignal,
): Promise<{ events: ChannelEvent[]; nextPollMs: number; failure?: string }> {
	const events: ChannelEvent[] = [];
	let nextPollMs = Number.POSITIVE_INFINITY;
	let failure: string | undefined;
	for (const subscription of subscriptions) {
		try {
			for (let page = 0; page < MAX_PAGES_PER_TICK; page++) {
				const result = pollPage(
					await client.rawRequest(
						"events/poll",
						{
							name: subscription.name,
							arguments: subscription.arguments,
							cursor: subscription.cursor,
						},
						signal ? { signal } : {},
					),
				);
				const bootstrapping = subscription.cursor === null;
				subscription.cursor = result.cursor;
				nextPollMs = Math.min(nextPollMs, result.nextPollMs);
				if (!bootstrapping) {
					events.push(...(await collectNewEvents(client, seen, result.events)));
				}
				if (!result.hasMore) break;
			}
		} catch (error) {
			if (signal?.aborted) break;
			failure ??= `${subscription.name}: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	if (seen.size > 5_000) {
		const keep = [...seen].slice(-2_500);
		seen.clear();
		for (const id of keep) seen.add(id);
	}
	return {
		events: events.sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
		nextPollMs: Number.isFinite(nextPollMs) ? nextPollMs : DEFAULT_POLL_MS,
		failure,
	};
}

function sameArguments(
	a: Record<string, string>,
	b: Record<string, string>,
): boolean {
	const aKeys = Object.keys(a).sort();
	const bKeys = Object.keys(b).sort();
	return (
		aKeys.length === bKeys.length &&
		aKeys.every((key, index) => key === bKeys[index] && a[key] === b[key])
	);
}

/** Match a pushed frame back to the subscription whose cursor it advances. */
function streamSubscriptionFor(
	subscriptions: ChannelSubscription[],
	frame: EventStreamFrame,
): ChannelSubscription | undefined {
	const named = subscriptions.filter(
		(subscription) => subscription.name === frame.subscription?.name,
	);
	return named.length === 1
		? named[0]
		: named.find((subscription) =>
				sameArguments(subscription.arguments, frame.subscription.arguments),
			);
}

/**
 * Yield batches of new events for the resolved subscriptions until aborted.
 * Prefers `events/stream` push delivery: each frame is delivered as it
 * arrives and a closed stream reopens from the cursors it last reported.
 * When the gateway does not offer the stream, or it keeps failing, this
 * keeps delivering through `events/poll`.
 */
export async function* eventBatches(input: {
	client: EventPollClient;
	subscriptions: ChannelSubscription[];
	seen: Set<string>;
	signal: AbortSignal;
	minPollMs?: number;
	log?: (line: string) => void;
}): AsyncGenerator<ChannelEvent[]> {
	const log = input.log ?? (() => {});
	if (input.client.openEventStream) {
		let failures = 0;
		while (!input.signal.aborted) {
			try {
				const stream = await input.client.openEventStream(input.subscriptions, {
					signal: input.signal,
				});
				if (!stream) break;
				for await (const frame of stream) {
					if (input.signal.aborted) return;
					failures = 0;
					const subscription = streamSubscriptionFor(
						input.subscriptions,
						frame,
					);
					if (subscription) subscription.cursor = frame.cursor;
					const events = await collectNewEvents(
						input.client,
						input.seen,
						frame.events,
					);
					if (events.length) yield events;
				}
				// A cleanly closed stream reopens from the delivered cursors.
				await sleep(MIN_POLL_MS, input.signal).catch(() => {});
			} catch (error) {
				if (input.signal.aborted) return;
				failures++;
				if (failures >= MAX_STREAM_FAILURES) {
					log(
						"tedix channel: events/stream unavailable; falling back to events/poll",
					);
					break;
				}
				const waitMs = Math.min(MAX_BACKOFF_MS, MIN_POLL_MS * 2 ** failures);
				log(
					`tedix channel: stream failed (${error instanceof Error ? error.message : String(error)}); retrying in ${Math.round(waitMs / 1000)}s`,
				);
				await sleep(waitMs, input.signal).catch(() => {});
			}
		}
	}
	let failures = 0;
	while (!input.signal.aborted) {
		const { events, nextPollMs, failure } = await pollOnce(
			input.client,
			input.subscriptions,
			input.seen,
			input.signal,
		);
		if (input.signal.aborted) return;
		if (events.length) yield events;

		let waitMs: number;
		if (failure !== undefined) {
			failures++;
			waitMs = Math.min(MAX_BACKOFF_MS, MIN_POLL_MS * 2 ** failures);
			log(
				`tedix channel: poll failed (${failure}); retrying in ${Math.round(waitMs / 1000)}s`,
			);
		} else {
			failures = 0;
			waitMs = Math.max(input.minPollMs ?? MIN_POLL_MS, nextPollMs);
		}
		await sleep(waitMs, input.signal).catch(() => {});
	}
}
