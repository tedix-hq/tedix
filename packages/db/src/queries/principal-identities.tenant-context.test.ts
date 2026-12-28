import { organizations, organizationMembers } from "../schema-pg/tables/access";
import { principalIdentities } from "../schema-pg/tables/organizations";
import { projects } from "../schema-pg/tables/work";
import { eq } from "drizzle-orm";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { type DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	bindPrincipalIdentity,
	resolveUserTenantIdentityContext,
} from "./principal-identities";

const ORG = "00000000-0000-4000-8000-000000000001";
const OTHER_ORG = "canonical-org";
const USER = "00000000-0000-4000-8000-000000000002";
const MEMBER = "00000000-0000-4000-8000-000000000003";
const ISSUER = "https://auth.example.test/P-project";
const TENANT = "org_acme";
const SUBJECT = "user-1";
const NOW = "2026-08-30T00:00:00.000Z";

describe("user tenant identity context", () => {
	let db: DbClient;
	let close: (() => void | Promise<void>) | undefined;
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
	});

	afterAll(async () => {
		await close?.();
	});

	beforeEach(async () => {
		await db.delete(projects);
		await db.delete(organizationMembers);
		await db.delete(principalIdentities);
		await db.delete(organizations);
		await db.insert(organizations).values([
			{ id: ORG, name: "Acme", slug: "acme", descopeTenantId: TENANT },
			{ id: OTHER_ORG, name: "Canonical", slug: "canonical" },
		]);
	});

	const externalIdentity = { provider: "Descope", issuer: `${ISSUER}/` };
	const resolve = (reviewProjectId?: string) =>
		resolveUserTenantIdentityContext(db, {
			reviewProjectId,
			organizationIdentity: { ...externalIdentity, subject: TENANT },
			userIdentity: { ...externalIdentity, subject: SUBJECT },
		});

	const insertMember = (
		overrides: Partial<typeof organizationMembers.$inferInsert>,
	) =>
		db.insert(organizationMembers).values({
			id: MEMBER,
			organizationId: ORG,
			userId: SUBJECT,
			email: "user@example.test",
			role: "admin",
			customPermissions: ["apps:read"],
			...overrides,
		});

	it("reads live review policy alongside the tenant identity", async () => {
		await db.insert(projects).values({
			id: "private-reviews",
			orgId: ORG,
			key: "REV",
			name: "Reviews",
			createdAt: NOW,
			metadata: { agentReviewTriage: { tediId: "triage-one" } },
		});
		await expect(resolve("private-reviews")).resolves.toMatchObject({
			organizationId: ORG,
			reviewProject: {
				project: {
					metadata: { agentReviewTriage: { tediId: "triage-one" } },
				},
			},
		});
		await db
			.update(projects)
			.set({ metadata: { agentReviewTriage: { tediId: "triage-two" } } })
			.where(eq(projects.id, "private-reviews"));
		expect(
			(await resolve("private-reviews"))?.reviewProject?.project?.metadata,
		).toEqual({ agentReviewTriage: { tediId: "triage-two" } });
		await db.delete(projects).where(eq(projects.id, "private-reviews"));
		expect((await resolve("private-reviews"))?.reviewProject).toEqual({
			id: "private-reviews",
			project: undefined,
		});
	});

	it.each(["active", "revoked", "other-issuer", "retired"] as const)(
		"preserves canonical organization precedence for a %s mapping",
		async (state) => {
			if (state === "retired") {
				await db
					.update(organizations)
					.set({ metadata: { retiredAt: NOW } })
					.where(eq(organizations.id, OTHER_ORG));
			}
			await db.insert(principalIdentities).values({
				id: "tenant-mapping",
				organizationId: OTHER_ORG,
				principalType: "organization",
				principalId: OTHER_ORG,
				provider: "descope",
				issuer:
					state === "other-issuer" ? "https://other.example.test" : ISSUER,
				subject: TENANT,
				status: state === "revoked" ? "revoked" : "active",
			});
			expect((await resolve())?.organizationId).toBe(
				state === "active" ? OTHER_ORG : ORG,
			);
		},
	);

	it("names a member by the subject they sign in with", async () => {
		await bindPrincipalIdentity(db, {
			organizationId: null,
			principalType: "user",
			principalId: USER,
			provider: "descope",
			issuer: ISSUER,
			subject: SUBJECT,
		});
		await insertMember({ userId: USER });

		await expect(resolve()).resolves.toMatchObject({
			canonicalUserId: USER,
			memberId: MEMBER,
			memberUserId: USER,
			memberDescopeUserId: SUBJECT,
		});
	});

	it.each(["external_agent", "browser_agent"] as const)(
		"preserves the %s membership kind for a legacy-only user",
		async (kind) => {
			await insertMember({ kind });

			await expect(resolve()).resolves.toMatchObject({
				canonicalUserId: null,
				memberId: MEMBER,
				memberKind: kind,
			});
		},
	);

	it("withholds membership authority until the membership is active", async () => {
		await insertMember({});
		const membership = eq(organizationMembers.id, MEMBER);

		for (const status of ["invited", "deactivated", null] as const) {
			await db.update(organizationMembers).set({ status }).where(membership);
			await expect(
				resolve(),
				`membership status: ${status}`,
			).resolves.toMatchObject({
				memberIsActive: false,
				memberRole: null,
				memberPermissionOverrides: null,
			});
		}

		await db
			.update(organizationMembers)
			.set({ status: "active" })
			.where(membership);
		await expect(resolve()).resolves.toMatchObject({
			memberIsActive: true,
			memberRole: "admin",
			memberPermissionOverrides: ["apps:read"],
		});
	});

	it("does not borrow membership authority from another tenant", async () => {
		await insertMember({ organizationId: OTHER_ORG });
		await expect(resolve()).resolves.toMatchObject({
			organizationId: ORG,
			memberId: null,
			memberIsActive: null,
			memberRole: null,
			memberPermissionOverrides: null,
		});
	});

	it("does not resolve retired organizations", async () => {
		await db
			.update(organizations)
			.set({ metadata: { retiredAt: NOW } })
			.where(eq(organizations.id, ORG));

		await expect(resolve()).resolves.toBeUndefined();
	});
});
