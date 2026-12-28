import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { organizations } from "../schema-pg/tables/access";
import { providerInstallations } from "../schema-pg/tables/routing";
import {
	getEmbeddedContactCompany,
	getEmbeddedContactUser,
	identifyEmbeddedContact,
	listEmbeddedContacts,
	resolveProviderContactInstallation,
} from "./embedded-contacts";

const providerKey = {
	providerOrganizationId: "provider",
	providerApiKeyId: "key",
	externalTenantId: "8042",
};
const base = {
	providerOrganizationId: providerKey.providerOrganizationId,
	installationId: "installed",
	hostUserId: "6190",
	now: "2026-09-12T00:00:00Z",
};
async function fixture({ secondBusiness = false } = {}) {
	const { db, pg, engine, close } = await createMigratedPostgres();
	onTestFinished(close);

	await pg.insert(organizations).values({
		id: "customer",
		name: "Original company",
		slug: "customer",
		descopeTenantId: "customer",
	});
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('provider', 'Provider', 'provider');
		INSERT INTO apps (id, organization_id, name, slug) VALUES ('app', 'provider', 'App', 'app');
		INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview)
			VALUES ('key', 'provider', 'Key', 'fixture-hash', 'fixture');
		INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id)
			VALUES ('workspace', 'customer', 'Workspace', 'user', 'test');
		INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('tedi', 'customer', 'Tedi', 'tedi');
	`);
	const installation = {
		...providerKey,
		id: base.installationId,
		providerAppId: "app",
		customerOrganizationId: "customer",
		primaryWorkspaceId: "workspace",
		primaryTediId: "tedi",
		allowedOrigin: "https://host.example",
		hostTenantArgument: "companyId",
		hostTenantNamespace: "host",
		provisionedBy: "test",
		status: "paused" as const,
		pausedAt: base.now,
	};
	await pg
		.insert(providerInstallations)
		.values(
			secondBusiness
				? [
						installation,
						{ ...installation, id: "second", externalTenantId: "999" },
					]
				: [installation],
		);
	return {
		db,
		identify(
			profile: Parameters<typeof identifyEmbeddedContact>[1]["profile"],
			overrides: Partial<typeof base & { hostRole: string }> = {},
		) {
			return identifyEmbeddedContact(db, { ...base, ...overrides, profile });
		},
		list(overrides: Partial<Parameters<typeof listEmbeddedContacts>[1]> = {}) {
			return listEmbeddedContacts(db, {
				providerOrganizationId: base.providerOrganizationId,
				kind: "people",
				limit: 50,
				offset: 0,
				...overrides,
			});
		},
	};
}

describe("durable embedded profiles", () => {
	it("patches paused profiles without changing installation authority", async () => {
		const { db, identify } = await fixture();
		const created = await identify(
			{
				user: {
					name: "Dana",
					email: "a@example.com",
					customAttributes: { a: 1, b: false },
				},
				company: { name: "Acme" },
			},
			{ hostRole: "owner" },
		);
		expect(created.user?.name).toBe("Dana");
		expect(created.company?.companyProfile?.name).toBe("Acme");

		const now = "2026-09-13T00:00:00Z";
		const next = await identify(
			{
				user: { name: null, customAttributes: { a: null, c: 0 } },
				company: { name: null },
			},
			{ now },
		);
		expect(next.user).toMatchObject({
			name: null,
			email: "a@example.com",
			firstSeenAt: base.now,
			lastSeenAt: now,
		});
		expect(next.user?.customAttributes).toEqual({ b: false, c: 0 });
		expect(next.company?.companyProfile?.name).toBeNull();
		const cleared = await identify(
			{
				user: { email: null, customAttributes: null },
			},
			{ now },
		);
		expect(cleared.user?.email).toBeNull();
		expect(cleared.user?.customAttributes).toEqual({});
		expect(
			await resolveProviderContactInstallation(db, providerKey),
		).toMatchObject({
			id: base.installationId,
			status: "paused",
			provenance: null,
		});
	});

	it("isolates provider keys, directory reads, and writes", async () => {
		const { db, identify, list } = await fixture();
		await identify({ user: { name: "Dana" } });
		for (const input of [
			{ ...providerKey, providerOrganizationId: "other" },
			{ ...providerKey, providerApiKeyId: "other" },
			{ ...providerKey, externalTenantId: "missing" },
		])
			expect(
				await resolveProviderContactInstallation(db, input),
			).toBeUndefined();
		await expect(
			identify(
				{ user: { name: "Wrong" } },
				{ providerOrganizationId: "other" },
			),
		).rejects.toThrow("not found");
		expect(
			await getEmbeddedContactCompany(db, "other", "installed"),
		).toBeUndefined();
		expect(
			await getEmbeddedContactUser(db, "other", "installed", "6190"),
		).toBeUndefined();
		expect(await list({ providerOrganizationId: "other" })).toEqual({
			people: [],
			companies: [],
			total: 0,
		});
	});

	it("paginates persisted contacts and searches literally past D1's LIKE cap", async () => {
		const { identify, list } = await fixture();
		const name =
			"Maximiliane Freifrau von und zu Hohenlohe-Langenburg-Ingelfingen";
		await identify({ user: { name: "Max" } }, { hostUserId: "1" });
		await identify(
			{ user: { name, email: "long@example.com" } },
			{ hostUserId: "2" },
		);
		await identify({}, { hostUserId: "3" });

		expect(await list({ limit: 1, offset: 1 })).toMatchObject({
			total: 3,
			people: [{ hostUserId: "2" }],
			companies: [{ installationId: base.installationId }],
		});
		for (const search of ["long@", name.toUpperCase()]) {
			expect(await list({ search })).toMatchObject({
				total: 1,
				people: [{ hostUserId: "2" }],
			});
		}
		expect(await list({ search: "%" })).toMatchObject({ total: 0, people: [] });
	});

	it("preserves simultaneous sparse updates to one user", async () => {
		const { db, identify } = await fixture();
		await Promise.all([
			identify({ user: { customAttributes: { a: 1 } } }),
			identify({ user: { customAttributes: { b: 2 } } }),
		]);
		expect(
			(await getEmbeddedContactUser(db, "provider", "installed", "6190"))
				?.customAttributes,
		).toEqual({ a: 1, b: 2 });
	});

	it("keeps the same host user distinct across businesses", async () => {
		const { db, identify, list } = await fixture({ secondBusiness: true });
		await identify({ user: { name: "First business user" } });
		await identify(
			{ user: { name: "Second business user" } },
			{ installationId: "second" },
		);
		await identify({}, { installationId: "second", hostUserId: "another" });
		expect(
			(await getEmbeddedContactUser(db, "provider", "installed", "6190"))?.name,
		).toBe("First business user");
		expect(
			await list({ installationId: "second", hostUserIds: [base.hostUserId] }),
		).toMatchObject({
			total: 1,
			people: [{ name: "Second business user" }],
		});
		expect(
			(await list({ kind: "companies", search: "999" })).companies,
		).toMatchObject([{ installationId: "second" }]);
	});

	it("preserves simultaneous sparse updates to one company", async () => {
		const { db, identify } = await fixture();
		await Promise.all([
			identify({ company: { customAttributes: { a: 1 } } }),
			identify({ company: { customAttributes: { b: 2 } } }),
		]);
		expect(
			(await getEmbeddedContactCompany(db, "provider", "installed"))
				?.companyProfile?.customAttributes,
		).toEqual({ a: 1, b: 2 });
	});

	it("bounds the merged attribute count across incremental updates", async () => {
		const { db, identify } = await fixture();
		const customAttributes = Object.fromEntries(
			Array.from({ length: 50 }, (_, i) => [`key${i}`, i]),
		);
		await identify({ user: { customAttributes } });
		await expect(
			identify({ user: { customAttributes: { overflow: 1 } } }),
		).rejects.toThrow();
		expect(
			(await getEmbeddedContactUser(db, "provider", "installed", "6190"))
				?.customAttributes,
		).toEqual(customAttributes);
	});
});
