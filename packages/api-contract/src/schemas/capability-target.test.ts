import { describe, expect, it } from "vite-plus/test";
import { capabilityTargetBlockReason } from "./capability-target";

describe("capabilityTargetBlockReason", () => {
	it("refuses trailing-dot forms of blocked hosts", () => {
		for (const url of [
			"https://localhost./v1",
			"https://api.tedix.ai./v1",
			"https://foo.local./v1",
			"https://127.0.0.1./v1",
		]) {
			expect(capabilityTargetBlockReason(url, "model routes")).not.toBeNull();
		}
	});

	it("accepts a public https host", () => {
		expect(
			capabilityTargetBlockReason(
				"https://openrouter.ai/api/v1",
				"model routes",
			),
		).toBeNull();
	});
});
