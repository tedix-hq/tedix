import assert from "node:assert/strict";
import {
	buildDurableCodemodeEvents,
	publishDurableCodemodeEvents,
} from "./durable-codemode-events";
import type { RuntimeEventOutbox } from "./runtime-event-outbox";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
const context = {
	tediId: "t",
	runId: "r",
	conversationId: "c",
	homeRunId: "home",
	createdAt: "2026-09-21T00:00:00.000Z",
};
const result = {
	calls: [
		{
			seq: 0,
			state: "completed",
			connector: "native",
			method: "read",
			args: { path: "a" },
			result: "ok",
		},
		{ seq: 1, state: "error" },
		{ seq: 2, state: "pending" },
	],
};
const events = buildDurableCodemodeEvents(
	{ action: "approve", executionId: "e", status: "completed", result },
	context,
);
assert.deepEqual(
	events.map((e) => e.kind),
	[
		"tool.completed",
		"tool.completed",
		"tool.failed",
		"tool.started",
		"approval.resolved",
		"run.completed",
	],
);
assert.equal(events[1]?.id, "r:durable-code:e:call:0:completed");
assert.equal(events.at(-1)?.id, "r:durable-code:run-completed:e");
assert.ok(
	events.every(
		(e) =>
			e.createdAt === context.createdAt &&
			e.runId === "r" &&
			e.conversationId === "c",
	),
);
assert.equal(events.at(-2)?.payload?.homeRunId, "home");
assert.deepEqual(events[0]?.payload?.result, result);
const rejected = buildDurableCodemodeEvents(
	{ action: "reject", executionId: "e", status: "rejected", result: {} },
	context,
);
assert.equal(rejected.at(-1)?.kind, "run.canceled");
assert.equal(
	buildDurableCodemodeEvents(
		{ action: "run", executionId: "e", status: "paused", result: {} },
		context,
	)[0]?.kind,
	"approval.requested",
);
assert.deepEqual(
	buildDurableCodemodeEvents(
		{ action: "rollback", executionId: "e", status: "error", result: {} },
		context,
	).map((event) => event.kind),
	["tool.failed"],
);

const approvals = [0, 1].flatMap(() =>
	buildDurableCodemodeEvents(
		{ action: "approve", executionId: "e", status: "paused", result: {} },
		context,
	),
);
assert.equal(approvals.length, 2);
const ids = [...events, ...approvals].map((event) => event.id);
assert.equal(new Set(ids).size, ids.length, "outbox keys must not collide");

// A local persistence exception remains telemetry failure without exposing
// event identity, payload, or provider content in operational logs.
const observations: TediRuntimeEvent[] = [];
const terminals: TediRuntimeEvent[] = [];
const failure = new Error("private-provider-message", {
	cause: new TypeError("private-cause"),
});
const logs: unknown[][] = [];
const original = console.error;
console.error = (...args: unknown[]) => {
	logs.push(args);
};
try {
	await publishDurableCodemodeEvents(
		{
			publish: async (event: TediRuntimeEvent) => {
				observations.push(event);
				throw failure;
			},
			publishTerminal: async (event: TediRuntimeEvent) => {
				terminals.push(event);
				throw failure;
			},
		} as unknown as RuntimeEventOutbox,
		events,
	);
} finally {
	console.error = original;
}
assert.deepEqual(observations, events.slice(0, -1));
assert.deepEqual(terminals, events.slice(-1));
assert.deepEqual(
	logs,
	events.map(() => [
		{
			component: "tedi-runtime-codemode",
			event: "tedi.durable_codemode_event_publish_failed",
			exception: { type: "Error", cause: { type: "TypeError" } },
		},
	]),
);
