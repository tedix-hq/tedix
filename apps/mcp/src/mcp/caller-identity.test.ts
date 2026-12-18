import { describe, expect, it } from "vite-plus/test";
import { shouldBypassCodeModeForCaller } from "./caller-identity-routing";

describe("configured direct transport eligibility", () => {
	const row = {
		toolId: "get_work",
		enabled: true,
		config: { nativeDirect: true },
	};
	it("refuses anonymous, absent, duplicate, disabled and wrong configured rows", () => {
		expect(
			shouldBypassCodeModeForCaller({ authType: "anonymous" }, "get_work", [
				row,
			]),
		).toBe(false);
		expect(shouldBypassCodeModeForCaller(undefined, "get_work", [row])).toBe(
			false,
		);
		for (const rows of [
			[],
			[row, row],
			[{ ...row, enabled: false }],
			[{ ...row, toolId: "other" }],
			[{ ...row, config: { nativeDirect: "true" } }],
		]) {
			expect(
				shouldBypassCodeModeForCaller({ authType: "oauth" }, "get_work", rows),
			).toBe(false);
		}
		expect(
			shouldBypassCodeModeForCaller({ authType: "oauth" }, "code", [row]),
		).toBe(false);
	});
});
