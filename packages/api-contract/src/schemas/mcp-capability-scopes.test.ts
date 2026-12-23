import { describe, expect, it } from "vite-plus/test";
import {
	isAdminAccessLevelOverrideTool,
	toolToAccessLevel,
} from "./mcp-capability-scopes";

describe("MCP capability scope mapping", () => {
	it("prioritizes access hints over tool names", () => {
		expect(toolToAccessLevel("gaps_resolve", { readOnlyHint: false })).toBe(
			"write",
		);
		expect(toolToAccessLevel("frobnicate_widget", { readOnlyHint: true })).toBe(
			"read",
		);
		expect(toolToAccessLevel("gaps_resolve", { destructiveHint: true })).toBe(
			"admin",
		);
	});

	it("distinguishes explicit admin tools from writes and the unknown-verb fallback", () => {
		expect(isAdminAccessLevelOverrideTool("cmo__promote_skill")).toBe(true);
		expect(isAdminAccessLevelOverrideTool("quarantine_skill_proposal")).toBe(
			true,
		);
		expect(isAdminAccessLevelOverrideTool("revoke_skill_run")).toBe(true);
		expect(isAdminAccessLevelOverrideTool("run_skill_workflow")).toBe(false);
		expect(toolToAccessLevel("frobnicate_widget")).toBe("admin");
		expect(isAdminAccessLevelOverrideTool("frobnicate_widget")).toBe(false);
	});
});
