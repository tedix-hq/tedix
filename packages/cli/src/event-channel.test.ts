import { expect, test, vi } from "bun:test";
import { runCodexEventChannel } from "./event-channel";
import { eventBatches, pollOnce } from "./event-poll-client";

test("delivers earlier poll events in the same tick when a later subscription fails", async () => {
	const controller = new AbortController();
	const event = {
		eventId: "comment-1",
		name: "work.item.commented",
		timestamp: "2026-12-18T05:00:00.000Z",
		data: {},
	};
	const subscriptions = [
		{ name: event.name, arguments: {}, cursor: "comments-before" },
		{
			name: "work.item.state_changed",
			arguments: {},
			cursor: "changes-before",
		},
	];
	const polled: unknown[] = [];
	const batches = eventBatches({
		client: {
			async rawRequest(method, params) {
				expect(method).toBe("events/poll");
				polled.push(params.name);
				if (params.name === event.name) {
					return { cursor: "comments-after", events: [event] };
				}
				throw new Error("state changes poll failed");
			},
		},
		subscriptions,
		seen: new Set(),
		signal: controller.signal,
		log: () => controller.abort(),
	});

	try {
		expect(await batches.next()).toEqual({ value: [event], done: false });
		expect(polled).toEqual([event.name, "work.item.state_changed"]);
		expect(subscriptions.map(({ cursor }) => cursor)).toEqual([
			"comments-after",
			"changes-before",
		]);
	} finally {
		controller.abort();
		await batches.return(undefined);
	}
});

test("polls after five streams fail before their first frame", async () => {
	const controller = new AbortController();
	const event = {
		eventId: "event-1",
		name: "work.item.commented",
		timestamp: "2026-12-18T00:00:00Z",
		data: {},
	};
	const subscription = { name: event.name, arguments: {}, cursor: "start" };
	let opens = 0;
	const rawRequest = vi.fn(async () => ({
		cursor: "next",
		events: [event],
	}));
	const batches = eventBatches({
		client: {
			async openEventStream() {
				// Stop a broken retry loop so the test fails without hanging.
				if (++opens > 5) controller.abort();
				return (async function* () {
					throw new Error("Stream disconnected");
				})();
			},
			rawRequest,
		},
		subscriptions: [subscription],
		seen: new Set(),
		signal: controller.signal,
		log(line) {
			if (line.includes("retrying")) {
				queueMicrotask(() => vi.runOnlyPendingTimers());
			}
		},
	});

	vi.useFakeTimers();
	try {
		expect(await batches.next()).toEqual({ done: false, value: [event] });
		expect(opens).toBe(5);
		expect(rawRequest).toHaveBeenCalledTimes(1);
		expect(rawRequest).toHaveBeenCalledWith(
			"events/poll",
			{ name: event.name, arguments: {}, cursor: "start" },
			{ signal: controller.signal },
		);
	} finally {
		controller.abort();
		await batches.return(undefined);
		vi.useRealTimers();
	}
});

test("logs a Codex queue error and delivers the next batch", async () => {
	const stop = new AbortController();
	const subscription = { name: "work.item.commented", arguments: {} };
	const logs: string[] = [];
	const queued: string[] = [];

	await runCodexEventChannel({
		client: {
			async rawRequest() {
				throw new Error("Unexpected poll");
			},
			async openEventStream() {
				return (async function* () {
					for (const id of ["first", "second"]) {
						yield {
							subscription,
							cursor: id,
							hasMore: false,
							events: [
								{
									name: subscription.name,
									eventId: id,
									timestamp: "2026-12-18T00:00:00Z",
									data: { comment_id: id },
								},
							],
						};
					}
					stop.abort();
				})();
			},
		},
		resolveSubscriptions: async () => [{ ...subscription, cursor: null }],
		driver: {
			async queue(_thread, message) {
				queued.push(message);
				if (queued.length === 1) throw new Error("queue unavailable");
				return { id: "queued", offset: 0 };
			},
			received: () => true,
			withdraw: () => false,
			resume: async () => false,
		},
		thread: "codex-thread",
		cwd: process.cwd(),
		signal: stop.signal,
		log: (line) => logs.push(line),
	});

	expect(queued).toEqual([
		expect.stringContaining("comment first"),
		expect.stringContaining("comment second"),
	]);
	expect(logs.slice(1)).toEqual([
		"tedix channel: 1 event(s) to codex-thread: failed (queue unavailable)",
		"tedix channel: 1 event(s) to codex-thread: codex_queue",
	]);
});

test("caps the gateway's next poll delay at five minutes", async () => {
	const result = await pollOnce(
		{
			rawRequest: async () => ({ cursor: "next", nextPollMs: 1e12 }),
		},
		[{ name: "work.item.commented", arguments: {}, cursor: null }],
		new Set(),
	);

	expect(result.nextPollMs).toBe(300_000);
});
