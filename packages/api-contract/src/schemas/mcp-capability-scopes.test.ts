import { describe, expect, it } from "vite-plus/test";
import {
	isAdminAccessLevelOverrideTool,
	toolToAccessLevel,
} from "./mcp-capability-scopes";

describe("MCP capability scope mapping", () => {
	it("uses an explicit write hint before read-like tool names", () => {
		expect(toolToAccessLevel("gaps_resolve", { readOnlyHint: false })).toBe(
			"write",
		);
		expect(toolToAccessLevel("gaps_resolve", { readOnlyHint: true })).toBe(
			"read",
		);
		expect(toolToAccessLevel("gaps_resolve", { destructiveHint: true })).toBe(
			"admin",
		);
	});

	it("flags only EXPLICIT admin ACCESS_LEVEL_OVERRIDES tools, not the unknown-verb fallback", () => {
		expect(isAdminAccessLevelOverrideTool("promote_skill")).toBe(true);
		expect(isAdminAccessLevelOverrideTool("quarantine_skill_proposal")).toBe(
			true,
		);
		expect(isAdminAccessLevelOverrideTool("revoke_skill_run")).toBe(true);
		expect(isAdminAccessLevelOverrideTool("cmo__promote_skill")).toBe(true);
		expect(isAdminAccessLevelOverrideTool("apply_role_template")).toBe(false);
		expect(isAdminAccessLevelOverrideTool("run_skill_workflow")).toBe(false);
		expect(toolToAccessLevel("frobnicate_widget")).toBe("admin");
		expect(isAdminAccessLevelOverrideTool("frobnicate_widget")).toBe(false);
	});
});
