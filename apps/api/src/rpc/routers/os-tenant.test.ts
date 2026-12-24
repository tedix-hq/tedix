import { migratedCoreFixture } from "../../../test/core-postgres";
/**
 * OS tenant resolution: service-binding-only access and the explicit
 * `features.os` provisioning gate.
 */
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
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

describe("osTenant.resolve", () => {
	it("refuses anything that is not a service-binding call", async () => {
		const client = createRouterClient(osTenantContractRouter, {
			context: context({} as BaseContext["db"], false),
		});
		await expect(client.resolve({ slug: "tedix" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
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
