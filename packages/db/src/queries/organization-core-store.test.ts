import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { billingPlanVersions } from "../schema/billing";
import { organizations } from "../schema/organizations";
import { organizationMembers } from "../schema/organization-members";
import { organizationPurposeCharters } from "../schema/organization-purpose";
import { apps } from "../schema/apps";
import { tedis } from "../schema/tedis";
import { workItems } from "../schema/work-items";
import { createMigratedStore } from "../test/migrated-stores";
import {
	inviteMember,
	acceptInvite,
	updateMember,
	updateMemberRole,
	addMember,
} from "./organization-members";
import {
	getMemberByCanonicalUserId,
	getMemberAccessByUserId,
	listTedisByMemberDescopeUserIds,
} from "./member-reads";
import {
	getUserOsMemberships,
	getUserOrganizationMemberships,
	getOrganizationAggregatorGateways,
} from "./member-memberships";
import * as domains from "./organization-domains";
import {
	createPurposeCharterRevision,
	getPurposeCharterById,
	listPurposeCharterRevisions,
} from "./organization-purpose/charter-revisions";
import { getOrganizationOwnerBrief } from "./organization-purpose/owner-brief";
import * as secrets from "./organization-secrets";
import { ensureOrgAndMember, ensurePersonalOrg } from "./organization-sync";
import * as organizationQueries from "./organizations/records";

const identityIssuer = "https://identity.example.test";
const externalSettlement = { settlementMode: "external" } as const;

async function expectUniqueViolation(write: PromiseLike<unknown>) {
	let error: unknown;
	try {
		await write;
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeInstanceOf(Error);
	const messages: string[] = [];
	for (let current = error; current instanceof Error; current = current.cause) {
		messages.push(current.message);
	}
	expect(messages.join("\n")).toMatch(
		/UNIQUE constraint failed|duplicate key value violates unique constraint/,
	);
}

for (const store of ["d1", "postgres"] as const) {
	describe(`Organization queries: ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			({ db, close } = await createMigratedStore(store));
			await db.insert(coreTable(db, billingPlanVersions)).values({
				id: "parity-starter",
				planKey: "starter",
				version: 1000,
				status: "active",
				name: "Starter",
				maxTedis: 1,
				maxCronJobsPerTedi: 1,
				maxIterationsPerTask: 1,
				effectiveAt: "2026-01-01T00:00:00.000Z",
			});
			await db.insert(coreTable(db, organizations)).values([
				{
					id: "org-a",
					name: "Alpha",
					slug: "alpha",
					descopeTenantId: "tenant-a",
					features: { os: true },
				},
				{
					id: "org-b",
					name: "Beta",
					slug: "beta",
					descopeTenantId: "tenant-b",
					features: { os: false },
				},
				{
					id: "retired",
					name: "Retired",
					slug: "retired",
					descopeTenantId: "tenant-retired",
					features: { os: true },
					metadata: { retiredAt: "2026-01-01" },
				},
			]);
		}, 30_000);
		afterAll(async () => {
			await close?.();
		});

		it("preserves invitations, tenant filters and owner guards", async () => {
			const first = await inviteMember(db, "org-a", "first@example.test");
			const second = await inviteMember(db, "org-a", "second@example.test");
			await acceptInvite(db, first.id, "subject");
			await updateMember(db, first.id, {
				userId: "person",
				role: "owner",
				customPermissions: ["apps:read"],
			});
			expect(
				(await getMemberByCanonicalUserId(db, "org-a", "person"))
					?.customPermissions,
			).toEqual(["apps:read"]);
			expect(
				await updateMemberRole(db, "org-a", first.id, "member"),
			).toBeUndefined();
			expect(
				await updateMemberRole(db, "org-b", first.id, "admin"),
			).toBeUndefined();
			await addMember(db, {
				organizationId: "org-b",
				descopeUserId: "subject",
				email: "first@example.test",
				status: "deactivated",
			});
			await addMember(db, {
				organizationId: "retired",
				descopeUserId: "subject",
				email: "first@example.test",
			});
			expect(
				await getMemberAccessByUserId(db, "org-a", "subject"),
			).toMatchObject({ role: "owner", status: "active" });
			expect(
				await getMemberAccessByUserId(db, "org-b", "subject"),
			).toMatchObject({ status: "deactivated" });
			expect(
				await getMemberAccessByUserId(db, "org-b", second.descopeUserId),
			).toBeUndefined();
			expect(
				(await getUserOsMemberships(db, "subject")).map(
					(row) => row.organizationId,
				),
			).toEqual(["org-a"]);
			expect(
				(await getUserOrganizationMemberships(db, "subject"))
					.map((row) => row.organizationId)
					.sort(),
			).toEqual(["org-a", "org-b"]);
		});

		it("filters gateway JSON booleans and keeps only live tedis", async () => {
			const table = coreTable(db, apps);
			await db.insert(table).values([
				{
					id: "gateway",
					organizationId: "org-a",
					name: "Gateway",
					slug: "alpha-unified",
					metadata: {
						mcpConfig: { authMode: "authenticated", codeMode: true },
					},
				},
				{
					id: "string-boolean",
					organizationId: "org-b",
					name: "False gateway",
					slug: "beta-unified",
					metadata: {
						mcpConfig: { authMode: "authenticated", codeMode: "true" },
					},
				},
			]);
			expect(
				await getOrganizationAggregatorGateways(db, ["org-a", "org-b"]),
			).toEqual(
				new Map([["org-a", { slug: "alpha-unified", customMcpDomain: null }]]),
			);
			await db.insert(coreTable(db, tedis)).values([
				{
					id: "live-tedi",
					organizationId: "org-a",
					name: "Live",
					slug: "live",
					descopeUserId: "tedi-subject",
				},
				{
					id: "retired-tedi",
					organizationId: "org-a",
					name: "Retired",
					slug: "retired",
					descopeUserId: "retired-subject",
					retiredAt: "2026-01-01",
				},
			]);
			expect(
				await listTedisByMemberDescopeUserIds(db, "org-a", [
					"tedi-subject",
					"retired-subject",
				]),
			).toEqual([
				{ descopeUserId: "tedi-subject", tediId: "live-tedi", avatar: null },
			]);
		});

		it("enforces domain eligibility, tenant leases and immediate removal", async () => {
			const input = {
				id: "claim",
				organizationId: "org-a",
				hostname: "alpha.example.test",
				verificationToken: "token",
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
			};
			expect(
				await domains.reserveOrganizationDomain(db, {
					...input,
					id: "disabled",
					organizationId: "org-b",
				}),
			).toBeNull();
			await domains.reserveOrganizationDomain(db, input);
			expect(
				await domains.reserveOrganizationDomain(db, {
					...input,
					id: "duplicate",
					hostname: "other.example.test",
				}),
			).toBeNull();
			expect(
				await domains.lockOrganizationDomain(
					db,
					"org-b",
					input.id,
					"provisioning",
				),
			).toBeNull();
			const lease = (await domains.lockOrganizationDomain(
				db,
				"org-a",
				input.id,
				"provisioning",
			))!;
			const verification = {
				id: input.id,
				organizationId: input.organizationId,
				status: "active",
				providerHostnameId: "provider",
			} as const;
			expect(
				await domains.finishOrganizationDomainVerification(db, {
					...verification,
					lease: "stale",
				}),
			).toBeNull();
			await domains.finishOrganizationDomainVerification(db, {
				...verification,
				lease: lease.updatedAt,
			});
			expect(
				await domains.resolveOrganizationHostname(db, "ALPHA.EXAMPLE.TEST."),
			).toMatchObject({ organizationId: "org-a" });
			expect(
				await domains.deleteOrganizationDomain(db, "org-a", input.id),
			).toBe(false);
			await domains.lockOrganizationDomain(db, "org-a", input.id, "removing");
			expect(
				await domains.resolveOrganizationHostname(db, input.hostname),
			).toBeNull();
			expect(
				await domains.deleteOrganizationDomain(db, "org-a", input.id),
			).toBe(true);
		});

		it("preserves charter history, one active revision and tenant-scoped owner briefs", async () => {
			const now = "2026-11-27T00:00:00.000Z";
			const charter = {
				id: "charter-1",
				orgId: "org-a",
				purpose: "First",
				principles: ["Keep evidence"],
				revisionReason: "Initial",
				createdAt: now,
			};
			await createPurposeCharterRevision(db, charter);
			await createPurposeCharterRevision(db, {
				...charter,
				id: "charter-2",
				purpose: "Second",
			});
			await expectUniqueViolation(createPurposeCharterRevision(db, charter));
			expect(
				(await listPurposeCharterRevisions(db, "org-a")).map((row) => [
					row.version,
					row.status,
				]),
			).toEqual([
				[2, "active"],
				[1, "superseded"],
			]);
			expect(
				(await getPurposeCharterById(db, "charter-1", "org-a"))?.principles,
			).toEqual(["Keep evidence"]);
			expect(
				await getPurposeCharterById(db, "charter-1", "org-b"),
			).toBeUndefined();
			const charterTable = coreTable(db, organizationPurposeCharters);
			const next = { ...charter, activatedAt: now, version: 3 };
			await db.insert(charterTable).values({
				...next,
				id: "charter-b",
				orgId: "org-b",
				version: 2,
			});
			await expectUniqueViolation(
				db.insert(charterTable).values({ ...next, id: "second-active" }),
			);
			await db.insert(charterTable).values({
				...next,
				id: "another-superseded",
				status: "superseded",
				supersededAt: now,
			});
			const work = {
				disposition: "accepted",
				admissionSpecRevision: "parity-spec",
				createdAt: now,
			} as const;
			await db.insert(coreTable(db, workItems)).values([
				{ ...work, id: "work-a", orgId: "org-a", title: "Alpha work" },
				{ ...work, id: "work-b", orgId: "org-b", title: "Beta work" },
			]);
			expect(
				await getOrganizationOwnerBrief(db, { orgId: "org-a", now }),
			).toMatchObject({
				purposeCharter: { id: "charter-2" },
				drift: { openWorkCount: 1, unlinkedOpenWorkCount: 1 },
			});
		});

		it("enforces canonical member uniqueness per organization while allowing unbound members", async () => {
			const memberTable = coreTable(db, organizationMembers);
			const member = (id: string, organizationId: string, userId?: string) => ({
				id,
				organizationId,
				userId,
				descopeUserId: `${id}-subject`,
				email: `${id}@example.test`,
			});
			await db
				.insert(memberTable)
				.values([
					member("canonical-a", "org-a", "canonical-user"),
					member("canonical-b", "org-b", "canonical-user"),
					member("unbound-1", "org-a"),
					member("unbound-2", "org-a"),
				]);
			await expectUniqueViolation(
				db
					.insert(memberTable)
					.values(member("duplicate", "org-a", "canonical-user")),
			);
		});

		it("isolates secret queries by organization and excludes encrypted values from metadata lists", async () => {
			const a = await secrets.createOrgSecret(db, {
				organizationId: "org-a",
				name: "token",
				encryptedValue: "cipher-a",
			});
			await secrets.createOrgSecret(db, {
				organizationId: "org-b",
				name: "token",
				encryptedValue: "cipher-b",
			});
			expect(await secrets.getOrgSecret(db, "org-b", "token")).toMatchObject({
				encryptedValue: "cipher-b",
			});
			const listed = await secrets.listOrgSecrets(db, "org-a");
			expect(listed.map((secret) => secret.id)).toEqual([a.id]);
			expect(listed[0]).not.toHaveProperty("encryptedValue");

			expect(await secrets.getOrgSecretById(db, "org-b", a.id)).toBeUndefined();
			expect(
				await secrets.updateOrgSecret(db, "org-b", a.id, {
					encryptedValue: "wrong-organization",
				}),
			).toBeUndefined();
			expect(await secrets.deleteOrgSecret(db, "org-b", a.id)).toBe(false);
			expect(await secrets.getOrgSecretById(db, "org-a", a.id)).toMatchObject({
				encryptedValue: "cipher-a",
			});

			expect(
				await secrets.updateOrgSecret(db, "org-a", a.id, {
					encryptedValue: "rotated",
					keyVersion: 2,
				}),
			).toMatchObject({ encryptedValue: "rotated", keyVersion: 2 });
			await secrets.deleteOrgSecret(db, "org-a", a.id);
			expect(await secrets.getOrgSecretById(db, "org-a", a.id)).toBeUndefined();
		});

		it("reconciles repeated provider login to one organization and member", async () => {
			const input = {
				...externalSettlement,
				descopeTenantId: "sync-tenant",
				identityIssuer,
				descopeUserId: "sync-user",
				email: "sync@example.test",
				organizationName: "Sync example",
			};
			const first = await ensureOrgAndMember(db, input);
			const second = await ensureOrgAndMember(db, input);
			expect(second.organization.id).toBe(first.organization.id);
			expect(second.member.id).toBe(first.member.id);
			expect(second.created).toEqual({ organization: false, member: false });
		});

		it("recovers a wrapped unique violation when another login creates the organization", async () => {
			const original = organizationQueries.createOrganization;
			const concurrentCreate = vi
				.spyOn(organizationQueries, "createOrganization")
				.mockImplementationOnce(async (...args) => {
					await original(...args);
					return original(...args);
				});
			try {
				const result = await ensureOrgAndMember(db, {
					...externalSettlement,
					descopeTenantId: "race-tenant",
					identityIssuer,
					descopeUserId: "race-user",
					email: "race@example.test",
					organizationName: "Race example",
				});
				expect(result.organization.descopeTenantId).toBe("race-tenant");
				expect(result.created).toEqual({ organization: false, member: true });
			} finally {
				concurrentCreate.mockRestore();
			}
		});

		it("reuses a personal organization and its canonical member", async () => {
			const login = (name: string) =>
				ensurePersonalOrg(
					db,
					"personal-user",
					name,
					"personal@example.test",
					identityIssuer,
					externalSettlement,
				);
			const first = await login("Person");
			const second = await login("Renamed Person");
			expect(second.created).toBe(false);
			expect(second.organization.id).toBe(first.organization.id);
			expect(second.organization.name).toBe("Person's organization");
			expect(second.member.id).toBe(first.member.id);
		});
	});
}
