import { describe, expect, it } from "vite-plus/test";
import { workCheckState } from "./work-check-state";

const ended = (laneResult?: Record<string, unknown>) => ({
	runtimeState: "completed",
	expiresAt: null,
	metadata: laneResult ? { laneResult } : null,
});

describe("workCheckState", () => {
	it("is pending with no run, and running while a run is live", () => {
		expect(workCheckState([])).toBe("pending");
		expect(workCheckState([{ runtimeState: "running", expiresAt: null }])).toBe(
			"running",
		);
	});
	it("takes passed or failed only from a recorded verdict", () => {
		const verdict = (v: string) =>
			workCheckState([ended({ outcome: "review_verdict", verdict: v })]);
		expect(verdict("pass")).toBe("passed");
		expect(verdict("fail")).toBe("failed");
		expect(verdict("cannot_judge")).toBe("pending");
		expect(workCheckState([ended({ outcome: "completed" })])).toBe("pending");
	});
});
