import type { LaneObservation } from "./lane-telemetry";
import { expect, test } from "bun:test";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import {
	createRuntimeStepPoller,
	tediTurnObservationCode,
	addTediTurnUsage,
	tediTurnTelemetry,
} from "./tedi-lane-turn";

test("throttles event bursts and flushes older pages before returning", async () => {
	const events = Array.from({ length: 252 }, (_, index) => ({
		id: `event-${index + 1}`,
		kind: "tool.started",
		sequence: index + 1,
		name: `tool-${index + 1}`,
	}));
	let available = 1;
	let now = 0;
	const calls: (string | undefined)[] = [];
	const logged: unknown[] = [];
	const poll = createRuntimeStepPoller(
		async (before) => {
			calls.push(before);
			const end = before ? Number(before) : available;
			const start = Math.max(0, end - 100);
			return {
				events: events.slice(start, end).reverse(),
				nextBefore: start ? String(start) : null,
			};
		},
		(step) => {
			logged.push(step.name);
		},
		() => now,
	);

	await poll(false);
	available = 250;
	for (let event = 0; event < 250; event++) await poll(false);
	expect(calls).toEqual([undefined]);
	expect(logged).toEqual(["tool-1"]);

	now += 3_000;
	await poll(false);
	expect(calls).toEqual([undefined, undefined]);
	expect(logged).toContain("tool-250");
	expect(logged).not.toContain("tool-101");

	available = events.length;
	await poll(true);
	expect(calls).toEqual([undefined, undefined, undefined, "152", "52"]);
	expect(logged).toHaveLength(events.length);
	expect(new Set(logged)).toEqual(new Set(events.map((event) => event.name)));
});

// The lane drops a receipt its schema refuses without a word, and the Attempt
// then names the tedi instead of the model.
test("the lane receipt names the model and tokens of the tedi turn", async () => {
	const runId = "tedi-id:mcp:run";
	const conversationId = "cto:session";
	const served = { model: "gpt-6.1-sol", provider: "azure-openai" };
	const usage = {
		...served,
		inputTokens: 900,
		outputTokens: 80,
		reasoningTokens: 30,
		cacheReadTokens: 600,
		cacheWriteTokens: null,
	};
	const events: Record<string, object> = {
		"run.completed": { usage },
		"message.completed": { payload: { role: "assistant", content: "Done" } },
	};
	const cognitive = {
		list_cognitive_runtime_events: async ({ kind }: { kind: string }) => ({
			events: events[kind]
				? [{ kind, runId, conversationId, ...events[kind] }]
				: [],
		}),
	};
	const observe = new Function(
		"cognitive",
		`return (${tediTurnObservationCode("cognitive.list_cognitive_runtime_events", conversationId, runId)})()`,
	);
	const observed = await observe(cognitive);
	const turn = {
		startedAt: "2026-12-26T03:56:35.014Z",
		finishedAt: "2026-12-26T03:57:25.398Z",
		finalMessage: "Done",
	};
	expect(observed).toMatchObject({ status: "completed", text: "Done" });
	expect(
		LaneTelemetryInputSchema.parse(tediTurnTelemetry(observed, turn)),
	).toMatchObject({
		...served,
		finalMessage: "Done",
		usage: { input: 900, cached: 600, output: 80, reasoning: 30 },
	});
	// A follow-up turn reports only itself; the run keeps both.
	const first = tediTurnTelemetry(observed, turn) as LaneObservation;
	const second = tediTurnTelemetry(observed, turn) as LaneObservation;
	expect(addTediTurnUsage(first, second)?.usage).toEqual({
		input: 1800,
		cached: 1200,
		output: 160,
		reasoning: 60,
	});
	expect(addTediTurnUsage(first, first)?.usage?.input).toBe(900);

	events["run.completed"] = {};
	expect(tediTurnTelemetry(await observe(cognitive), turn)).toBeUndefined();
});
