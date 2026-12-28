import { describe, expect, it } from "vite-plus/test";
import { catalogSourceForR2Path } from "./catalog-sync-source";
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
		expect(catalogSourceForR2Path("catalog/approved", policy)).toBe(
			policy.sources[0],
		);
		expect(
			catalogSourceForR2Path("catalog/approved/registry_servers.json", policy),
		).toBe(policy.sources[0]);
		for (const path of [
			"catalog/claude/registry_servers.json",
			"catalog/approved-old/apps.json",
			"catalog/approved/../other/servers.json",
		])
			expect(catalogSourceForR2Path(path, policy)).toBeUndefined();
	});
});
