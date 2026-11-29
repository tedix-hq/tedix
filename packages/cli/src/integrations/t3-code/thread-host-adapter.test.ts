import { expect, it } from "bun:test";
import {
	t3Headroom,
	t3TurnResult,
	type T3ThreadState,
} from "./thread-host-adapter";

it("only accepts a terminal response from the run sent by the admitted Attempt", () => {
	const state: T3ThreadState = {
		thread: {
			threadId: "thread-1",
			status: "completed",
			latestRunId: "run-2",
			activeRunId: null,
			providerInstanceId: "example",
			model: "test-model",
			worktreePath: "/example/checkout",
			pendingRequestCount: 0,
		},
		error: null,
		messages: [
			{ role: "assistant", runId: "run-1", text: "Earlier reply" },
			{ role: "assistant", runId: "run-2", text: "Current reply" },
		],
	};
	expect(() => t3TurnResult(state, "run-1")).toThrow("different latest run");
	expect(t3TurnResult(state, "run-2")).toEqual({
		exit: 0,
		message: "Current reply",
	});
	expect(() =>
		t3TurnResult({ ...state, messages: state.messages.slice(0, 1) }, "run-2"),
	).toThrow("without an answer for this run");
});

it("uses exhausted model-specific quota only for the matching model before reset", () => {
	const now = Date.parse("2026-01-01T12:00:00Z");
	const reset = now + 60_000;
	const provider = {
		instanceId: "example",
		installed: true,
		enabled: true,
		status: "ready",
		usageLimits: {
			checkedAt: new Date(now).toISOString(),
			windows: [
				{ usedPercent: 30 },
				{
					usedPercent: 100,
					modelIds: ["frontier"],
					resetsAt: new Date(reset).toISOString(),
				},
			],
		},
	};
	expect(t3Headroom(provider, "frontier", now, 300_000)).toBe(0);
	expect(t3Headroom(provider, "light", now, 300_000)).toBe(70);
	expect(t3Headroom(provider, "frontier", reset, 300_000)).toBe(70);
	expect(
		t3Headroom(provider, "frontier", now + 300_001, 300_000),
	).toBeUndefined();
});
