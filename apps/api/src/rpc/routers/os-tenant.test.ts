import { migratedCoreFixture } from "../../../test/core-postgres";
/**
 * OS tenant resolution: service-binding-only access and the explicit
 * `features.os` provisioning gate.
 */
import { DatabaseSync } from "node:sqlite";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { organizations } from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { createContext } from "../context";
import { osTenantContractRouter } from "./os-tenant";

function context(
	db: BaseContext["db"],
	serviceBinding: boolean,
	env = { ENVIRONMENT: "test" } as unknown as CloudflareEnv,
): BaseContext {
	const headers = new Headers();
	if (serviceBinding) {
		headers.set("X-Service-Binding", "true");
	}
	return {
		authType: "none",
		db,
		env,
		headers,
		url: new URL("https://api/rpc/osTenant/resolve"),
	} as BaseContext;
}

function d1Fixture() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(schemaDdl(organizations));
	return sqlite;
}

describe("osTenant.resolve", () => {
	it("refuses anything that is not a service-binding call", async () => {
		const client = createRouterClient(osTenantContractRouter, {
			context: context({} as BaseContext["db"], false),
		});
		await expect(client.resolve({ slug: "tedix" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	it("rechecks an unprovisioned replica tenant on the primary", async () => {
		const sqlite = d1Fixture();
		sqlite.exec(`INSERT INTO organizations (id, name, slug, features)
			VALUES ('org-provisioned', 'provisioned', 'provisioned', '{"os":true}')`);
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
		const { db, engine } = await migratedCoreFixture();
		await engine.exec(`INSERT INTO organizations (id, name, slug, features) VALUES
			('org-provisioned', 'provisioned', 'provisioned', '{"os":true}'),
			('org-unflagged', 'unflagged', 'unflagged', '{"sso":true}'),
			('org-nofeatures', 'nofeatures', 'nofeatures', NULL)`);
		const client = createRouterClient(osTenantContractRouter, {
			context: context(db, true),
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
		const sqlite = d1Fixture();
		sqlite.exec(`INSERT INTO organizations (id, name, slug, features)
			VALUES ('org-provisioned', 'provisioned', 'provisioned', '{"os":true}')`);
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
			context: context(createDbClient(flaky), true),
		});

		await expect(client.resolve({ slug: "provisioned" })).resolves.toEqual({
			provisioned: true,
			organizationId: "org-provisioned",
			descopeTenantId: null,
		});
		expect(refusals).toBe(0);
	});
});

it("requires service authentication and re-reads hostname claim removal", async () => {
	const { db, url, engine } = await migratedCoreFixture();
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as unknown as CloudflareEnv;
	await engine.exec(`
		INSERT INTO organizations (id,name,slug,features)
		VALUES ('org-alpha','Alpha','alpha','{"os":true}');
		INSERT INTO cms_domain_claims
			(id,organization_id,hostname,kind,verification_token,provider_hostname_id,status,expires_at,created_at,updated_at)
		VALUES ('domain','org-alpha','share.example.com','organization','proof','provider','active','2099-01-01','2026-01-01','2026-01-01');
	`);
	await expect(
		createRouterClient(osTenantContractRouter, {
			context: context(db, false, env),
		}).resolveHostname({ hostname: "share.example.com" }),
	).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	const resolveHostname = () =>
		withCoreStore(env, () =>
			createRouterClient(osTenantContractRouter, {
				context: context(coreDb(env), true, env),
			}).resolveHostname({ hostname: "share.example.com" }),
		);
	expect(await resolveHostname()).toMatchObject({
		provisioned: true,
		organizationId: "org-alpha",
		slug: "alpha",
	});
	await engine.exec("UPDATE cms_domain_claims SET status='removing'");
	expect(await resolveHostname()).toMatchObject({
		provisioned: false,
		organizationId: null,
		slug: null,
	});
});

it("resolves tenants on Postgres without using an available legacy D1 binding", async () => {
	const { url, engine } = await migratedCoreFixture();
	const legacyRead = vi.fn(() => {
		throw new Error("legacy D1 read");
	});
	await engine.exec(`INSERT INTO organizations(id,name,slug,features)
		VALUES ('fictional-tenant','Fictional','fictional','{"os":false}')`);
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		DB: { withSession: legacyRead, prepare: legacyRead },
	} as unknown as CloudflareEnv;
	await withCoreStore(env, async () => {
		const client = createRouterClient(osTenantContractRouter, {
			context: context(coreDb(env), true, env),
		});
		expect(await client.resolve({ slug: "fictional" })).toMatchObject({
			provisioned: false,
		});
		expect(
			await client.resolveHostname({ hostname: "missing.example.com" }),
		).toMatchObject({ provisioned: false });
		expect(legacyRead).not.toHaveBeenCalled();
	});
});
