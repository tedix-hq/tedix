import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as aih from "@tedix/auth/aih-mcp-server";
import * as providers from "@tedix/db/queries/connection-providers";
import type { DbClient } from "@tedix/db/client";
import { syncDeclaredConnectionScopes } from "./connection-scope-sync";

const env = {
	DESCOPE_PROJECT_ID: "project",
	DESCOPE_MANAGEMENT_KEY: "test-key",
};
afterEach(() => vi.restoreAllMocks());

describe("connection scope sync", () => {
	it("refuses a tenant update to another app's server", async () => {
		vi.spyOn(aih, "loadDescopeMcpServer").mockResolvedValue({
			id: "server",
			name: "Other",
			tags: ["app:other"],
		});
		const update = vi.spyOn(aih, "updateDescopeMcpServer");
		await expect(
			syncDeclaredConnectionScopes({
				db: {} as DbClient,
				env,
				appSlug: "mail-app",
				config: {
					descopeResourceId: "server",
					connectionProviderId: "mail",
					connectionScopes: ["Mail.Read"],
					toolScopes: { mail: ["mail.read"] },
				},
				syncProviderDefaults: false,
				dryRun: false,
			}),
		).rejects.toThrow("not owned by app");
		expect(update).not.toHaveBeenCalled();
	});

	it("does not mutate Descope or shared defaults in a tenant dry-run", async () => {
		const list = vi.spyOn(providers, "listConnectionProviders");
		vi.spyOn(aih, "loadDescopeMcpServer").mockResolvedValue({
			id: "server",
			name: "Mail",
			tags: ["app:mail-app"],
		});
		const update = vi.spyOn(aih, "updateDescopeMcpServer");
		await syncDeclaredConnectionScopes({
			db: {} as DbClient,
			env,
			appSlug: "mail-app",
			config: {
				descopeResourceId: "server",
				connectionProviderId: "mail",
				connectionScopes: ["Mail.Read"],
				toolScopes: { mail: ["mail.read"] },
			},
			syncProviderDefaults: false,
		});
		expect(list).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
	});
});
