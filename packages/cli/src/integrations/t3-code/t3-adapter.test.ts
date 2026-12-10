import { afterEach, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import {
	isCompatibleT3Version,
	t3TurnResult,
	type T3ThreadState,
} from "./t3-adapter";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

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
	expect(
		t3TurnResult({ ...state, messages: state.messages.slice(0, 1) }, "run-2"),
	).toMatchObject({ exit: 0 });
	// T3 answers the send before its thread lists the new run: keep waiting.
	const sent = "run:thread:thread-1:ordinal:3";
	for (const latestRunId of [null, "run:thread:thread-1:ordinal:2"])
		expect(
			t3TurnResult(
				{
					...state,
					thread: { ...state.thread, status: "running", latestRunId },
				},
				sent,
			),
		).toBeUndefined();
	// A later run means another turn took the thread.
	expect(() =>
		t3TurnResult(
			{
				...state,
				thread: {
					...state.thread,
					latestRunId: "run:thread:thread-1:ordinal:4",
				},
			},
			sent,
		),
	).toThrow("different latest run");
	expect(isCompatibleT3Version("t3 v0.1.13")).toBe(true);
	expect(isCompatibleT3Version("0.1.13")).toBe(true);
	expect(isCompatibleT3Version("t3 v0.1.14")).toBe(true);
	expect(isCompatibleT3Version("0.2.0")).toBe(true);
	expect(isCompatibleT3Version("1.0.0")).toBe(true);
	expect(isCompatibleT3Version("t3 v0.1.12")).toBe(false);
	expect(isCompatibleT3Version("0.0.9")).toBe(false);
	expect(isCompatibleT3Version("unknown")).toBe(false);
});
