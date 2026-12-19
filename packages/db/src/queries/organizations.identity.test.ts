/**
 * Organization identity — slugs, external identity lookups, retirement and the
 * personal-organization join, executed against the D1 facade. The facade
 * rejects `db.transaction()` and duplicate output column names, so every query
 * here is also checked against those D1 invariants.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { apiKeys } from "../schema/api-keys";
import { apps } from "../schema/apps";
import { appCatalog } from "../schema/catalog";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "../schema/control-plane";
import { memoryDomains, memoryFacts } from "../schema/memory-facts";
import { organizationMembers } from "../schema/organization-members";
import {
	DEFAULT_ORGANIZATION_FEATURES_BY_PLAN,
	organizations,
} from "../schema/organizations";
import { principalIdentities } from "../schema/principal-identities";
import { tediRationaleRecords } from "../schema/rationale-records";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	bindOrganizationExternalIdentity,
	generateUniqueSlug,
	getOrganizationByDescopeId,
	getOrganizationByExternalIdentity,
	getOrganizationById,
	getOrganizationBySlug,
	getPersonalOrganization,
	isSlugAvailable,
	listOrganizations,
	retireOrganization,
} from "./organizations/records";
import {
	bindPrincipalIdentity,
	PrincipalIdentityConflictError,
} from "./principal-identities";

const NOW = "2026-10-20T12:00:00.000Z";
const RETIRED_AT = "2026-10-21T08:00:00.000Z";

let sqlite: DatabaseSync | undefined;

function setup(foreignKeys = false): DbClient {
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"};`);
	sqlite.exec(
		schemaDdl(
			organizations,
			organizationMembers,
			principalIdentities,
			tedis,
			apiKeys,
			apps,
			...(foreignKeys
				? [
						appCatalog,
						runtimeProfiles,
						policyPacks,
						workspaceTemplateSets,
						memoryDomains,
						memoryFacts,
						tediRationaleRecords,
					]
				: []),
		),
	);
	return createDbClient(createD1Facade(sqlite));
}

afterEach(() => {
	vi.restoreAllMocks();
	sqlite?.close();
	sqlite = undefined;
});

function org(
	id: string,
	overrides: Partial<typeof organizations.$inferInsert> = {},
) {
	return {
		id,
		name: id,
		slug: id,
		createdAt: NOW,
		updatedAt: NOW,
		...overrides,
	};
}

describe("slugs", () => {
	it("returns an available slug when the base and random suffix collide", async () => {
		const db = setup();
		vi.spyOn(Math, "random").mockReturnValue(0.123456789);
		await db
			.insert(organizations)
			.values([org("acme-gmbh"), org("acme-gmbh-4fzz")]);

		const slug = await generateUniqueSlug(db, "Acme GmbH!");

		expect(slug).toMatch(/^acme-gmbh-[a-z0-9]+$/);
		expect(await isSlugAvailable(db, slug)).toBe(true);
	});
});

describe("lookups", () => {
	it("resolves a normalized external identity without letting another organization take it over", async () => {
		const db = setup();
		await db
			.insert(organizations)
			.values([org("org-first"), org("org-second")]);
		const identity = {
			provider: "descope",
			issuer: "https://auth.example.test/P-project",
			subject: "T_shared",
		};

		await bindOrganizationExternalIdentity(db, "org-first", {
			...identity,
			provider: "Descope",
			issuer: `${identity.issuer}/`,
		});
		await expect(
			bindOrganizationExternalIdentity(db, "org-second", identity),
		).rejects.toBeInstanceOf(PrincipalIdentityConflictError);
		await expect(
			getOrganizationByExternalIdentity(db, identity),
		).resolves.toMatchObject({
			id: "org-first",
		});
	});

	it("does not resolve an organization through a user-bound identity", async () => {
		const db = setup();
		await db.insert(organizations).values(org("org-host"));
		const identity = {
			provider: "descope",
			issuer: "https://auth.example.test/P-project",
			subject: "U_person",
		};
		await bindPrincipalIdentity(db, {
			organizationId: "org-host",
			principalType: "user",
			// Matching IDs across principal types must not make a user identity an org identity.
			principalId: "org-host",
			...identity,
		});

		expect(
			await getOrganizationByExternalIdentity(db, identity),
		).toBeUndefined();
	});
});

describe("retireOrganization", () => {
	it("hides the retired tenant, disables its dependants, and preserves tedi memory", async () => {
		const db = setup(true);
		await db.insert(organizations).values([
			org("org-1", {
				slug: "acme",
				descopeTenantId: "T_acme",
				metadata: { contactEmail: "ops@example.test" },
				features: { os: true, maxApps: 2 },
			}),
			org("org-bystander", { descopeTenantId: "T_bystander" }),
		]);
		await db.insert(tedis).values([
			{ id: "tedi-live", organizationId: "org-1", name: "CTO", slug: "cto" },
			{
				id: "tedi-gone",
				organizationId: "org-1",
				name: "Old",
				slug: "old-retired-tedi-gone",
				retiredAt: "2026-05-01T00:00:00.000Z",
				retiredSlug: "old",
				status: "paused",
				runtimeState: "archived",
				isolateAgentId: "old",
			},
			{
				id: "tedi-bystander",
				organizationId: "org-bystander",
				name: "Other",
				slug: "other",
				status: "active",
			},
		]);
		await db.insert(apiKeys).values([
			{
				id: "key-active",
				organizationId: "org-1",
				name: "deploy",
				keyHash: "hash-active",
				keyPreview: "tdx_…a",
				status: "active",
			},
			{
				id: "key-bystander",
				organizationId: "org-bystander",
				name: "deploy",
				keyHash: "hash-bystander",
				keyPreview: "tdx_…b",
				status: "active",
			},
		]);
		const site = { name: "Site", slug: "site", visibility: "public" } as const;
		await db.insert(apps).values([
			{ ...site, id: "app-1", organizationId: "org-1" },
			{ ...site, id: "app-bystander", organizationId: "org-bystander" },
		]);
		const member = {
			descopeUserId: "U1",
			email: "u1@example.test",
			status: "active",
		} as const;
		await db.insert(organizationMembers).values([
			{ ...member, id: "m-1", organizationId: "org-1" },
			{ ...member, id: "m-bystander", organizationId: "org-bystander" },
		]);
		await db.insert(memoryFacts).values({
			id: "fact-retained",
			organizationId: "org-1",
			tediId: "tedi-live",
			content: "Workspace knowledge",
			factType: "pattern",
		});
		await db.insert(tediRationaleRecords).values({
			id: "rationale-retained",
			orgId: "org-1",
			tediId: "tedi-live",
			action: "record",
			rationale: "Workspace history",
			createdAt: NOW,
		});

		const retired = await retireOrganization(db, {
			id: "org-1",
			retiredAt: RETIRED_AT,
			retiredBy: "U-admin",
			features: { ...DEFAULT_ORGANIZATION_FEATURES_BY_PLAN.starter, os: false },
			metadata: {
				contactEmail: "ops@example.test",
				retiredAt: RETIRED_AT,
				retiredSlug: "acme",
				memoryRetained: true,
			},
		});

		expect(retired?.id).toBe("org-1");
		await expect(getOrganizationById(db, "org-1")).resolves.toMatchObject({
			slug: "acme-retired-org-1",
			descopeTenantId: "T_acme",
			features: { os: false },
		});
		expect(
			await getOrganizationBySlug(db, "acme-retired-org-1"),
		).toBeUndefined();
		expect(await isSlugAvailable(db, "acme")).toBe(true);
		expect(await getOrganizationByDescopeId(db, "T_acme")).toBeUndefined();
		await expect(
			getOrganizationByDescopeId(db, "T_bystander"),
		).resolves.toMatchObject({
			id: "org-bystander",
		});
		expect((await listOrganizations(db)).map((row) => row.id)).toEqual([
			"org-bystander",
		]);

		expect(await db.select().from(tedis).orderBy(tedis.id)).toMatchObject([
			{ id: "tedi-bystander", retiredAt: null, status: "active" },
			{
				id: "tedi-gone",
				retiredAt: "2026-05-01T00:00:00.000Z",
				slug: "old-retired-tedi-gone",
			},
			{
				id: "tedi-live",
				retiredAt: RETIRED_AT,
				slug: "cto-retired-tedi-live",
				isolateAgentId: "cto",
				status: "paused",
				runtimeState: "archived",
			},
		]);
		expect(await db.select().from(apiKeys).orderBy(apiKeys.id)).toMatchObject([
			{ id: "key-active", status: "revoked", revokedBy: "U-admin" },
			{ id: "key-bystander", status: "active" },
		]);
		expect(await db.select().from(apps).orderBy(apps.id)).toMatchObject([
			{ id: "app-1", visibility: "disabled" },
			{ id: "app-bystander", visibility: "public" },
		]);
		expect(
			await db
				.select()
				.from(organizationMembers)
				.orderBy(organizationMembers.id),
		).toMatchObject([
			{ id: "m-1", status: "deactivated" },
			{ id: "m-bystander", status: "active" },
		]);
		expect(await db.select({ id: memoryFacts.id }).from(memoryFacts)).toEqual([
			{ id: "fact-retained" },
		]);
		expect(
			await db
				.select({ id: tediRationaleRecords.id })
				.from(tediRationaleRecords),
		).toEqual([{ id: "rationale-retained" }]);
	});
});

describe("getPersonalOrganization", () => {
	it("returns the user's live personal organization with its own identity", async () => {
		const db = setup();
		await db.insert(organizations).values([
			org("org-team", { type: "organization", name: "Team" }),
			org("org-personal-retired", {
				type: "personal",
				name: "Old personal",
				metadata: { retiredAt: RETIRED_AT },
			}),
			org("org-personal", { type: "personal", name: "Personal" }),
			org("org-personal-other", { type: "personal", name: "Someone else" }),
		]);
		const member = (id: string, organizationId: string, user: string) => ({
			id,
			organizationId,
			descopeUserId: user,
			email: `${user}@example.test`,
			name: "Member display name",
			createdAt: RETIRED_AT,
			status: "active" as const,
		});
		await db
			.insert(organizationMembers)
			.values([
				member("m-team", "org-team", "U1"),
				member("m-retired", "org-personal-retired", "U1"),
				member("m-personal", "org-personal", "U1"),
				member("m-other", "org-personal-other", "U2"),
				member("m-team-only", "org-team", "U3"),
				member("m-retired-only", "org-personal-retired", "U3"),
			]);

		const personal = await getPersonalOrganization(db, "U1");

		expect(personal).toMatchObject({
			id: "org-personal",
			name: "Personal",
			createdAt: NOW,
		});
		expect(await getPersonalOrganization(db, "U3")).toBeUndefined();
	});
});
