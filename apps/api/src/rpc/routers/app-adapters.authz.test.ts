import { createRouterClient } from "@orpc/server";
import { upsertAdapter } from "@tedix/db/queries/adapters";
import { createApp } from "@tedix/db/queries/app-records";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { describe, expect, it } from "vite-plus/test";
import { bindTestContexts } from "../test-context";
import { assertAdapterGatewayOrganization } from "./app-adapter-gateway-org";
import { appAdaptersContractRouter } from "./app-adapters";

const ORGANIZATION_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const APP_ID = "53146845-24c0-4e89-b681-9309a98156a3";

const { userContext, apiKeyContext } = bindTestContexts({
	organizationId: ORGANIZATION_ID,
	url: "https://api.tedix.test/rpc/app-adapters",
});

describe("app-adapters authorization-plane composition", () => {
	it("requires apps:read permission for human reads", async () => {
		const client = createRouterClient(appAdaptersContractRouter, {
			context: userContext({ permissions: [] }),
		});

		await expect(client.list({ appId: APP_ID })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("requires apps:read scope for machine reads", async () => {
		const client = createRouterClient(appAdaptersContractRouter, {
			context: apiKeyContext({ scopes: [] }),
		});

		await expect(
			client.get({ appId: APP_ID, adapterId: "adapter-1" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("requires apps:update permission for human mutations", async () => {
		const client = createRouterClient(appAdaptersContractRouter, {
			context: userContext({ permissions: ["apps:read"] }),
		});

		await expect(
			client.create({
				adapterType: "custom",
				appId: APP_ID,
				name: "Governed adapter",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("requires apps:write scope for machine mutations", async () => {
		const client = createRouterClient(appAdaptersContractRouter, {
			context: apiKeyContext({ scopes: ["apps:read"] }),
		});

		await expect(
			client.update({
				adapterId: "adapter-1",
				appId: APP_ID,
				enabled: true,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("returns the same not-found error for foreign and unknown adapter IDs in every adapter handler", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		try {
			await engine.query(
				`INSERT INTO organizations (id, name, slug)
				 VALUES ($1, 'Caller organization', 'caller'), ('other-organization', 'Other', 'other')`,
				[ORGANIZATION_ID],
			);
			const app = await createApp(db, {
				organizationId: ORGANIZATION_ID,
				name: "Caller app",
				slug: "caller-app",
			});
			const otherApp = await createApp(db, {
				organizationId: "other-organization",
				name: "Other app",
				slug: "other-app",
			});
			if (!app || !otherApp) throw new Error("Failed to create fixture apps");
			const adapter = await upsertAdapter(db, {
				appId: otherApp.id,
				name: "Fixture adapter",
				adapterType: "custom",
			});
			const client = createRouterClient(appAdaptersContractRouter, {
				context: apiKeyContext({ db, scopes: ["apps:read", "apps:write"] }),
			});
			const methods = [
				"get",
				"update",
				"delete",
				"enable",
				"disable",
				"setPriority",
			] as const;
			for (const method of methods) {
				for (const adapterId of [adapter.id, "unknown-adapter"]) {
					await expect(
						client[method]({ appId: app.id, adapterId, priority: 1 }),
						method,
					).rejects.toMatchObject({
						code: "NOT_FOUND",
						message: "Adapter not found",
					});
				}
			}
		} finally {
			await close();
		}
	});

	describe("service-binding adapter organization", () => {
		const OTHER_ORGANIZATION_ID = "9d8c7b6a-5e4f-4d3c-8b2a-1f0e9d8c7b6a";
		const config = (organizationId: string) => ({
			serverUrl: "https://unused.example/mcp",
			auth: { type: "service-binding", organizationId, mcpSlug: "catalog" },
		});
		const admin = userContext({
			permissions: ["apps:update"],
			userRole: "admin",
		});

		it("refuses an organization admin naming another organization", () => {
			expect(() =>
				assertAdapterGatewayOrganization(
					admin,
					ORGANIZATION_ID,
					config(OTHER_ORGANIZATION_ID),
				),
			).toThrow(/own organization/);
			expect(() =>
				assertAdapterGatewayOrganization(
					apiKeyContext({ scopes: ["apps:write"] }),
					ORGANIZATION_ID,
					config(OTHER_ORGANIZATION_ID),
				),
			).toThrow(/own organization/);
		});

		it("allows the app's own organization, a platform operator, and other configs", () => {
			assertAdapterGatewayOrganization(
				admin,
				ORGANIZATION_ID,
				config(ORGANIZATION_ID),
			);
			assertAdapterGatewayOrganization(
				apiKeyContext({ scopes: ["platform:admin"] }),
				ORGANIZATION_ID,
				config(OTHER_ORGANIZATION_ID),
			);
			assertAdapterGatewayOrganization(admin, ORGANIZATION_ID, null);
			assertAdapterGatewayOrganization(admin, ORGANIZATION_ID, {
				serverUrl: "https://example.com/mcp",
			});
		});
	});
});
