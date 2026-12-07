/**
 * OS tenant resolution: service-binding-only access and the explicit
 * `features.os` provisioning gate.
 */

import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import * as coreStoreClient from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { organizations, cmsDomainClaims } from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { createContext } from "../context";
import { osTenantContractRouter } from "./os-tenant";

let sqlite: DatabaseSync;

function context(serviceBinding: boolean): BaseContext {
	const headers = new Headers();
	if (serviceBinding) {
		headers.set("X-Service-Binding", "true");
		headers.set("X-Service-Binding", "true");
	}
	return {
		authType: "none",
		db: createDbClient(createD1Facade(sqlite)) as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers,
		url: new URL("https://api/rpc/osTenant/resolve"),
	} as BaseContext;
}

function seedOrganization(slug: string, features: string | null) {
	sqlite
		.prepare(
			`INSERT INTO organizations (id, name, slug, features)
				VALUES (?, ?, ?, ?)`,
		)
		.run(`org-${slug}`, slug, slug, features);
}

describe("osTenant.resolve", () => {
	beforeEach(() => {
		sqlite = new DatabaseSync(":memory:");
		sqlite.exec("PRAGMA foreign_keys = OFF;");
		sqlite.exec(schemaDdl(organizations));
	});

	it("refuses anything that is not a service-binding call", async () => {
		const client = createRouterClient(osTenantContractRouter, {
			context: context(false),
		});
		await expect(client.resolve({ slug: "tedix" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	it("rechecks an unprovisioned replica tenant on the primary", async () => {
		seedOrganization("provisioned", JSON.stringify({ os: true }));
		const replicaSqlite = new DatabaseSync(":memory:");
		replicaSqlite.exec(schemaDdl(organizations));
		replicaSqlite.exec(`INSERT INTO organizations (id, name, slug, features)
			VALUES ('org-provisioned', 'provisioned', 'provisioned', '{"os":false}')`);
		const replica = createD1Facade(replicaSqlite);
		const primary = createD1Facade(sqlite);
		const withSession = vi.fn((constraint: string) =>
			constraint === "first-primary" ? primary : replica,
		);
		const request = new Request("https://api.internal/rpc/osTenant/resolve", {
			method: "POST",
			headers: { "X-Service-Binding": "true" },
		});
		const client = createRouterClient(osTenantContractRouter, {
			context: createContext(request, {
				DB: { withSession },
			} as unknown as CloudflareEnv),
		});
		try {
			await expect(
				client.resolve({ slug: "provisioned" }),
			).resolves.toMatchObject({
				provisioned: true,
				organizationId: "org-provisioned",
			});
			expect(withSession.mock.calls).toEqual([
				["first-unconstrained"],
				["first-primary"],
			]);
			await expect(client.resolve({ slug: "missing" })).resolves.toMatchObject({
				provisioned: false,
				organizationId: null,
			});
			expect(withSession).toHaveBeenCalledTimes(3);
		} finally {
			replicaSqlite.close();
		}
	});

	it("resolves only organizations with the explicit os feature", async () => {
		seedOrganization("provisioned", JSON.stringify({ os: true }));
		seedOrganization("unflagged", JSON.stringify({ sso: true }));
		seedOrganization("nofeatures", null);
		const client = createRouterClient(osTenantContractRouter, {
			context: context(true),
		});

		await expect(client.resolve({ slug: "provisioned" })).resolves.toEqual({
			provisioned: true,
			organizationId: "org-provisioned",
			descopeTenantId: null,
		});
		await expect(client.resolve({ slug: "unflagged" })).resolves.toEqual({
			provisioned: false,
			organizationId: null,
			descopeTenantId: null,
		});
		await expect(client.resolve({ slug: "nofeatures" })).resolves.toEqual({
			provisioned: false,
			organizationId: null,
			descopeTenantId: null,
		});
		await expect(client.resolve({ slug: "missing" })).resolves.toEqual({
			provisioned: false,
			organizationId: null,
			descopeTenantId: null,
		});
	});

	it("rides out a brief D1 overload instead of refusing the tenant", async () => {
		seedOrganization("provisioned", JSON.stringify({ os: true }));
		const facade = createD1Facade(sqlite);
		let refusals = 1;
		const flaky = new Proxy(facade, {
			get(target, key, receiver) {
				if (key === "prepare" && refusals > 0) {
					refusals -= 1;
					return () => {
						throw new Error(
							"D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
						);
					};
				}
				const value = Reflect.get(target, key, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const client = createRouterClient(osTenantContractRouter, {
			context: {
				...context(true),
				db: createDbClient(flaky) as BaseContext["db"],
			} as BaseContext,
		});

		await expect(client.resolve({ slug: "provisioned" })).resolves.toEqual({
			provisioned: true,
			organizationId: "org-provisioned",
			descopeTenantId: null,
		});
		expect(refusals).toBe(0);
	});
});

describe("osTenant.resolveHostname", () => {
	beforeEach(() => {
		sqlite = new DatabaseSync(":memory:");
		sqlite.exec(schemaDdl(organizations, cmsDomainClaims));
		sqlite.exec("CREATE TABLE cms_sites (id TEXT PRIMARY KEY)");
		seedOrganization("alpha", JSON.stringify({ os: true }));
		sqlite.exec(
			`INSERT INTO cms_domain_claims (id,organization_id,hostname,kind,verification_token,provider_hostname_id,status,expires_at,created_at,updated_at) VALUES ('domain','org-alpha','share.example.com','organization','proof','provider','active','2027-01-01','2026-01-01','2026-01-01');`,
		);
	});
	it("requires service authentication and re-reads claim removal on every lookup", async () => {
		const api = createRouterClient(osTenantContractRouter, {
			context: context(true),
		});
		await expect(
			createRouterClient(osTenantContractRouter, {
				context: context(false),
			}).resolveHostname({ hostname: "share.example.com" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(
			await api.resolveHostname({ hostname: "share.example.com" }),
		).toMatchObject({
			provisioned: true,
			organizationId: "org-alpha",
			slug: "alpha",
		});
		sqlite.exec("UPDATE cms_domain_claims SET status='removing'");
		expect(
			await api.resolveHostname({ hostname: "share.example.com" }),
		).toMatchObject({ provisioned: false, organizationId: null, slug: null });
	});
});

it("resolves tenants on Postgres without using an available legacy D1 binding", async () => {
	const fixture = await createPGliteFacade();
	const legacyRead = vi.fn(() => {
		throw new Error("legacy D1 read");
	});
	const store = vi.spyOn(coreStoreClient, "createCoreStore").mockResolvedValue({
		db: fixture.db,
		close: async () => {},
	});
	try {
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../../../../packages/db/drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		await fixture.engine.exec(`INSERT INTO organizations(id,name,slug,features)
			VALUES ('fictional-tenant','Fictional','fictional','{"os":false}')`);
		const env = {
			CORE_STORE: "postgres",
			DB: { withSession: legacyRead, prepare: legacyRead },
		} as unknown as CloudflareEnv;
		await withCoreStore(env, async () => {
			const client = createRouterClient(osTenantContractRouter, {
				context: {
					authType: "none",
					db: fixture.db,
					env,
					headers: new Headers({ "X-Service-Binding": "true" }),
					url: new URL("https://api.internal/rpc/osTenant/resolve"),
				} as BaseContext,
			});
			expect(await client.resolve({ slug: "fictional" })).toMatchObject({
				provisioned: false,
			});
			expect(
				await client.resolveHostname({ hostname: "missing.example.com" }),
			).toMatchObject({ provisioned: false });
			expect(legacyRead).not.toHaveBeenCalled();
		});
	} finally {
		store.mockRestore();
		await fixture.close();
	}
});
