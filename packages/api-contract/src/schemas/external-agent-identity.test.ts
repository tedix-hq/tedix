import { describe, expect, it } from "vite-plus/test";
import {
	ExternalAgentPrincipalMetadataSchema,
	externalAgentScopeCeiling,
} from "./external-agent-identity";

describe("external-agent enrollment ceiling", () => {
	it("refuses admin scopes for codex-cloud while allowing work reads", () => {
		const refused = ExternalAgentPrincipalMetadataSchema.safeParse({
			platform: "codex-cloud",
			allowedScopes: ["platform:admin"],
		});
		expect(refused.error?.issues).toEqual([
			{
				code: "custom",
				path: ["allowedScopes"],
				message: "Cloud enrollment forbids platform:admin",
			},
		]);
		expect(
			ExternalAgentPrincipalMetadataSchema.safeParse({
				platform: "codex-cloud",
				allowedScopes: ["mcp:work.read"],
			}).success,
		).toBe(true);
	});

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
