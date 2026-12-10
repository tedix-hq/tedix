import { describe, expect, it } from "vite-plus/test";
import { workItemState } from "./work-item-state";

describe("workItemState", () => {
	it("maps disposition, live Attempt and readiness to one state", () => {
		const ready = { ready: true, state: "ready" };
		expect(workItemState({ disposition: "completed" })).toBe("completed");
		expect(workItemState({ disposition: "cancelled" })).toBe("cancelled");
		expect(workItemState({ disposition: "proposed" })).toBe("waiting");
		expect(
			workItemState({ disposition: "accepted", attemptState: "running" }),
		).toBe("running");
		expect(workItemState({ disposition: "accepted", readiness: ready })).toBe(
			"ready",
		);
		expect(
			workItemState({
				disposition: "accepted",
				readiness: { ready: false, state: "landed_verifying" },
			}),
		).toBe("landed");
		expect(
			workItemState({
				disposition: "accepted",
				readiness: { ready: false, state: "dependencies_blocked" },
			}),
		).toBe("waiting");
		expect(workItemState({ disposition: "accepted" })).toBeNull();
	});
});
