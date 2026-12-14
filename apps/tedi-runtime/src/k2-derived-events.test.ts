import assert from "node:assert/strict";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import {
	K2_SEND_ATTEMPTS,
	K2DerivedRuntimeEventPublisher,
	K2PublishError,
} from "./k2-derived-events";

const runtimeEvent = {
	id: "run-1:tool.1.completed",
	tediId: "tedi-1",
	kind: "tool.completed",
	conversationId: "tedi-1:agent:main:main",
	runId: "run-1",
	sequence: 3,
	payload: { arguments: { token: "must-not-leak" }, result: "private" },
	runtime: { backend: "cloudflare-agents" },
	createdAt: "2026-10-01T12:00:00.000Z",
} as TediRuntimeEvent;

// The producer uses the current K2 Workers binding shape and emits no payload.
{
	const sent: Uint8Array[] = [];
	const publisher = new K2DerivedRuntimeEventPublisher({
		async send(records) {
			sent.push(...records.map((record) => record.content));
			return { success: true };
		},
	});
	await publisher.publish(runtimeEvent);
	assert.equal(sent.length, 1);
	const body = JSON.parse(new TextDecoder().decode(sent[0]));
	assert.equal(body.version, 1);
	assert.equal(body.eventId, runtimeEvent.id);
	assert.equal(body.kind, runtimeEvent.kind);
	assert.equal("payload" in body, false);
	assert.equal(JSON.stringify(body).includes("must-not-leak"), false);
}

// Retryable rejections and thrown sends are retried; consumers dedupe on eventId.
{
	const results = [
		() => Promise.reject(new Error("Network connection lost")),
		() =>
			Promise.resolve({
				success: false,
				error: { message: "capacity", retryable: true },
			}),
		() => Promise.resolve({ success: true }),
	];
	const delays: number[] = [];
	const publisher = new K2DerivedRuntimeEventPublisher(
		{ send: () => results.shift()!() },
		async (ms) => {
			delays.push(ms);
		},
	);
	await publisher.publish(runtimeEvent);
	assert.equal(results.length, 0);
	assert.equal(delays.length, 2);
}

// Exhausted or non-retryable failures surface the K2 reason for the log line.
for (const retryable of [true, false]) {
	let sends = 0;
	const publisher = new K2DerivedRuntimeEventPublisher(
		{
			async send() {
				sends++;
				return { success: false, error: { message: "capacity", retryable } };
			},
		},
		async () => {},
	);
	await assert.rejects(
		() => publisher.publish(runtimeEvent),
		(error: unknown) =>
			error instanceof K2PublishError &&
			error.message === "capacity" &&
			error.retryable === retryable &&
			error.attempts === (retryable ? K2_SEND_ATTEMPTS : 1),
	);
	assert.equal(sends, retryable ? K2_SEND_ATTEMPTS : 1);
}
