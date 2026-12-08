import { describe, expect, it } from "vite-plus/test";
import { describeOfferedRoute } from "./routing-route";

describe("describeOfferedRoute", () => {
	const route = {
		tool: "thread-host",
		model: "claudeAgent/sonnet-5-5",
		effort: "medium",
	};

	it("keeps one short line and drops dated plan notes", () => {
		const line = describeOfferedRoute(
			route,
			"General multi-file coding. Until the Claude plan renews on 6 Dec, prefer claudeAgent/claude-fable-5-2 for hard work and keep the rest cheap.",
		);
		expect(line).toBe(
			"thread-host sonnet-5-5 medium, General multi-file coding",
		);
	});

	it("lets an owner override win and caps the length", () => {
		expect(describeOfferedRoute(route, "x", "Owner line")).toBe("Owner line");
		expect(
			describeOfferedRoute(route, "a".repeat(300)).length,
		).toBeLessThanOrEqual(120);
	});
});
