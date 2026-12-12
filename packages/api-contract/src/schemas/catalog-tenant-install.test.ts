import { describe, expect, it } from "vite-plus/test";
import { InstallTenantMcpAppInputSchema } from "@tedix/api-contract/schemas/catalog-install";

describe("InstallTenantMcpAppInputSchema", () => {
	it("rejects platform-admin scope for tenant installs", () => {
		expect(() =>
			InstallTenantMcpAppInputSchema.parse({
				catalogAppSlug: "firecrawl",
				targetAggregatorSlug: "acme-unified",
				toolScopes: ["platform:admin"],
			}),
		).toThrow();
	});
});
