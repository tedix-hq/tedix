import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { readTenantStoreMigrationFiles } from "../../scripts/tenant-store-migrations";
import { tenantStoreMigrations } from "./migrations";
import { requireWorkspaceScope } from "./router";

describe("TenantStore router", () => {
	it("refuses scopes without a workspace", () => {
		expect(() => requireWorkspaceScope({ organizationId: "org_a" })).toThrow(
			"requires workspaceId",
		);
		expect(() =>
			requireWorkspaceScope({ organizationId: " ", workspaceId: "ws" }),
		).toThrow("requires organizationId");
	});
});

describe("TenantStore migrations module", () => {
	it("matches tenant-store-drizzle", () => {
		const dir = fileURLToPath(
			new URL("../../tenant-store-drizzle", import.meta.url),
		);
		expect(tenantStoreMigrations).toEqual(readTenantStoreMigrationFiles(dir));
	});
});
