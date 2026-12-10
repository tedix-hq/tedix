import { describe, expect, it } from "vite-plus/test";
import { isSupportedCatalogR2Path } from "./catalog-sync-source";
const policy = {
	version: 1 as const,
	frequentProviderSlugs: ["example"],
	sources: [
		{
			source: "claude" as const,
			adapter: "claude-registry" as const,
			endpoint: "https://registry.example/servers",
			r2Prefix: "catalog/approved",
		},
	],
};
describe("published catalog source policy", () => {
	it("admits the configured namespace without accepting old or adjacent prefixes", () => {
		expect(isSupportedCatalogR2Path("catalog/approved", policy)).toBe(true);
		expect(
			isSupportedCatalogR2Path(
				"catalog/approved/registry_servers.json",
				policy,
			),
		).toBe(true);
		for (const path of [
			"catalog/claude/registry_servers.json",
			"catalog/approved-old/apps.json",
			"catalog/approved/../other/servers.json",
		])
			expect(isSupportedCatalogR2Path(path, policy)).toBe(false);
	});
});
