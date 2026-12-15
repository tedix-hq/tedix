import { describe, expect, it } from "bun:test";
import { RunnerThroughput } from "./runner-throughput";

const AT = Date.parse("2026-10-30T10:07:30Z");

describe("RunnerThroughput", () => {
	it("counts run steps, failure and limit reasons and lock waits by minute", () => {
		const data = new RunnerThroughput();
		data.record(AT, "routed", "hard (hard): t3/opencode chosen by Clef");
		data.record(
			AT,
			"run-failed",
			"credential_exchange at execution: Error: timed out",
		);
		data.record(AT, "run-failed", "Attempt estimated cost limit reached ($0)");
		data.record(AT, "run-failed", "Your weekly usage quota has been exhausted");
		data.record(AT, "deferred", "Attempt estimated cost limit reached ($0)");
		data.record(AT, "skipped", "repository is busy");
		data.record(
			AT + 60_000,
			"checkout-prepared",
			"origin/main reused after 0.1 s waiting for the source lock; 1775.2 s waiting for the worktree lock; ready in 1776.0 s",
		);
		data.record(AT, "run-failed", "macOS dark wake");

		expect(data.pending(AT)[0]?.minutes).toEqual({
			"7": {
				events: { routed: 1, "run-failed": 3 },
				reasons: {
					"run-failed: credential_exchange at execution": 1,
					"run-failed: cost limit": 1,
					"run-failed: provider limit": 1,
					"deferred: cost limit": 1,
				},
			},
			"8": {
				events: {},
				reasons: {},
				worktreeLockWaitMs: 1_775_200,
				sourceLockWaitMs: 100,
			},
		});
	});
});
