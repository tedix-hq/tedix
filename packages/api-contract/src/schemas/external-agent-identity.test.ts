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

	it("fails closed without a ceiling except for owner_user", () => {
		const ceiling = (
			metadata: Record<string, unknown>,
			credentialBindingType = "aih_m2m",
		) => externalAgentScopeCeiling({ credentialBindingType, metadata });
		expect(ceiling({}, "owner_user")).toBeUndefined();
		expect(() => ceiling({})).toThrow();
		expect(() => ceiling({}, "github_actions_oidc")).toThrow();
		expect(ceiling({ allowedScopes: [] })).toEqual([]);
		expect(() => ceiling({ platform: "codex-cloud" }, "owner_user")).toThrow();
		expect(() => ceiling({ allowedScopes: "mcp:work.read" })).toThrow();
	});
});
