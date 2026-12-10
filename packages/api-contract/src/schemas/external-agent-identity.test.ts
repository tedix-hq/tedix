import { describe, expect, it } from "vite-plus/test";
import { externalAgentScopeCeiling } from "./external-agent-identity";

describe("external-agent enrollment ceiling", () => {
	it("preserves legacy principals and denies missing or malformed cloud ceilings", () => {
		expect(externalAgentScopeCeiling({})).toBeUndefined();
		expect(externalAgentScopeCeiling({ allowedScopes: [] })).toEqual([]);
		expect(() =>
			externalAgentScopeCeiling({ platform: "codex-cloud" }),
		).toThrow();
		expect(() =>
			externalAgentScopeCeiling({ allowedScopes: "mcp:work.read" }),
		).toThrow();
	});
});
