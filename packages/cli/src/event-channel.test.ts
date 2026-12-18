import { expect, test } from "bun:test";
import { eventBatches } from "./event-channel";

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
