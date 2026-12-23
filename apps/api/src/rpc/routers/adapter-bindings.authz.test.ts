import { createRouterClient } from "@orpc/server";
import { upsertAdapter } from "@tedix/db/queries/adapters";
import { setBinding } from "@tedix/db/queries/app-adapter-secret-bindings/mutations";
import { createApp } from "@tedix/db/queries/app-records";
import { createOrgSecret } from "@tedix/db/queries/organization-secrets";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { bindTestContexts } from "../test-context";
import { adapterBindingsContractRouter } from "./adapter-bindings";

const ORGANIZATION_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const APP_ID = "53146845-24c0-4e89-b681-9309a98156a3";

const { userContext, apiKeyContext } = bindTestContexts({
	organizationId: ORGANIZATION_ID,
	url: "https://api.tedix.test/rpc/adapter-bindings",
});

function notFoundDb(): BaseContext["db"] {
	return {
		query: {
			appAdapters: { findFirst: async () => undefined },
			apps: { findFirst: async () => undefined },
		},
	} as unknown as BaseContext["db"];
}

describe("adapter-bindings authorization-plane composition", () => {
	it("requires apps:read permission for human reads", async () => {
		const client = createRouterClient(adapterBindingsContractRouter, {
			context: userContext({ permissions: [] }),
		});

		await expect(client.listByApp({ appId: APP_ID })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("requires apps:read scope for machine reads", async () => {
		const client = createRouterClient(adapterBindingsContractRouter, {
			context: apiKeyContext({ scopes: [] }),
		});

		await expect(client.get({ bindingId: "binding-1" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("requires apps:update permission for human writes", async () => {
		const client = createRouterClient(adapterBindingsContractRouter, {
			context: userContext({ permissions: ["apps:read"] }),
		});

		await expect(
			client.deleteByPath({
				adapterId: "adapter-1",
				configPath: "apiKey",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("requires apps:write scope for machine writes", async () => {
		const client = createRouterClient(adapterBindingsContractRouter, {
			context: apiKeyContext({ scopes: ["apps:read"] }),
		});

		await expect(
			client.deleteByPath({
				adapterId: "adapter-1",
				configPath: "apiKey",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("keeps the human admin-or-owner requirement ahead of storage reads", async () => {
		const client = createRouterClient(adapterBindingsContractRouter, {
			context: userContext({
				permissions: ["apps:update"],
				userRole: "member",
			}),
		});

		await expect(
			client.deleteByPath({
				adapterId: "adapter-1",
				configPath: "apiKey",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("lets a scoped machine principal reach tenant-scoped storage checks", async () => {
		const context = apiKeyContext({ scopes: ["apps:write"] });
		context.db = notFoundDb();
		const client = createRouterClient(adapterBindingsContractRouter, {
			context,
		});

		await expect(
			client.deleteByPath({
				adapterId: "adapter-1",
				configPath: "apiKey",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("lists adapter usage only for organization secrets in the caller's organization", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		try {
			await engine.query(
				`INSERT INTO organizations (id, name, slug)
				 VALUES ($1, 'Caller organization', 'caller'), ('other-organization', 'Other', 'other')`,
				[ORGANIZATION_ID],
			);
			const context = apiKeyContext({ scopes: ["apps:read"] });
			context.db = db;
			const client = createRouterClient(adapterBindingsContractRouter, {
				context,
			});
			const own = await createOrgSecret(context.db, {
				organizationId: ORGANIZATION_ID,
				name: "token",
				encryptedValue: "cipher-own",
			});
			const other = await createOrgSecret(context.db, {
				organizationId: "other-organization",
				name: "token",
				encryptedValue: "cipher-other",
			});

			await expect(
				client.listAdaptersUsingSecret({
					secretId: own.id,
					secretScope: "organization",
				}),
			).resolves.toEqual({ adapterIds: [] });
			await expect(
				client.listAdaptersUsingSecret({
					secretId: other.id,
					secretScope: "organization",
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		} finally {
			await close();
		}
	});
});

describe("adapter binding audit trail", () => {
	it("stores an audit row for set and both delete procedures", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		try {
			await engine.query(
				"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Fixture organization', 'fixture')",
				[ORGANIZATION_ID],
			);
			const context = apiKeyContext({ scopes: ["apps:write"] });
			context.db = db;
			const client = createRouterClient(adapterBindingsContractRouter, {
				context,
			});
			const app = await createApp(db, {
				organizationId: ORGANIZATION_ID,
				name: "Fixture app",
				slug: "fixture-app",
			});
			if (!app) throw new Error("Failed to create fixture app");
			const { id: adapterId } = await upsertAdapter(db, {
				appId: app.id,
				name: "Fixture adapter",
				adapterType: "custom",
			});
			const secret = await createOrgSecret(db, {
				organizationId: ORGANIZATION_ID,
				name: "token",
				encryptedValue: "fixture-ciphertext",
			});
			const metadata = {
				adapterId,
				configPath: "auth.token",
				secretScope: "organization" as const,
				secretId: secret.id,
			};
			const auditRows = async () =>
				(
					await engine.query(
						"SELECT organization_id, action, resource_type, resource_id, metadata FROM audit_events",
					)
				).rows;
			const auditRow = (action: string, id: string) => ({
				organization_id: ORGANIZATION_ID,
				action,
				resource_type: "adapter_binding",
				resource_id: id,
				metadata,
			});

			const binding = await client.set({ ...metadata, appId: app.id });
			const setRow = auditRow("adapter_binding.set", binding.id);
			expect(await auditRows()).toEqual([setRow]);

			await expect(client.delete({ bindingId: binding.id })).resolves.toEqual({
				success: true,
			});
			const deleteRow = auditRow("adapter_binding.deleted", binding.id);
			expect(await auditRows()).toEqual(
				expect.arrayContaining([setRow, deleteRow]),
			);

			const next = await setBinding(
				db,
				adapterId,
				app.id,
				metadata.configPath,
				secret.id,
				metadata.secretScope,
			);
			const path = { adapterId, configPath: metadata.configPath };
			await expect(client.deleteByPath(path)).resolves.toEqual({
				success: true,
			});
			await expect(client.deleteByPath(path)).resolves.toEqual({
				success: false,
			});
			const rows = await auditRows();
			expect(rows).toHaveLength(3);
			expect(rows).toEqual(
				expect.arrayContaining([
					setRow,
					deleteRow,
					auditRow("adapter_binding.deleted", next.id),
				]),
			);
		} finally {
			await close();
		}
	});
});
