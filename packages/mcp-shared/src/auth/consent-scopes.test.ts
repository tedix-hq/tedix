import { describe, expect, it } from "vite-plus/test";
import { selectConsentPreset } from "./consent-scopes";
describe("human consent presets", () => {
	it("selects task permissions without unknown or administrative authority", () => {
		expect(
			selectConsentPreset(
				[
					"openid",
					"mcp:work.read",
					"mcp:work.write",
					"connections.execute",
					"mcp:work.admin",
					"connections.admin",
					"platform:admin",
					"unknown.write",
				].map((name) => ({ name, required: true })),
				"tasks",
			),
		).toEqual([
			"openid",
			"mcp:work.read",
			"mcp:work.write",
			"connections.execute",
		]);
	});
});
