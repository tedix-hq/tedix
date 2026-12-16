import { describe, expect, it } from "vite-plus/test";
import type { WorkItem } from "../../schema/work-items";
import { workAttemptLimitReason } from "./attempt-limit";

function item(overrides: Partial<WorkItem>) {
	return {
		id: "w1",
		maxAttempts: 2,
		metadata: null,
		executorType: "tedi",
		dispatchState: null,
		...overrides,
	} as WorkItem;
}

describe("workAttemptLimitReason", () => {
	it("names the allowed maxAttempts range for an invalid cap", () => {
		expect(workAttemptLimitReason(item({ maxAttempts: 21 }))).toContain(
			"1 to 20",
		);
		expect(
			workAttemptLimitReason(
				item({ maxAttempts: 6, metadata: { factoryCycle: {} } as never }),
			),
		).toContain("1 to 5");
	});

	it("gives the full tedix command for an exhausted limit", () => {
		expect(workAttemptLimitReason(item({ maxAttempts: 1 }))).toContain(
			"tedix work attempt-grant w1",
		);
	});
});
