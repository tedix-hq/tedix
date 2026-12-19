import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import { principalIdentities } from "../schema/principal-identities";
import { projects } from "../schema/projects";
import { tediObjectives } from "../schema/tedi-objectives";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { createPGliteFacade } from "../test/pglite-facade";
import { schemaDdl } from "../test/schema-ddl";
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

for (const store of ["d1", "postgres"] as const) {
	describe(`user tenant identity context: ${store}`, () => {
		let db: DbClient;
		let close: (() => void | Promise<void>) | undefined;
		let sqlite: DatabaseSync;
		const queries: string[] = [];

		beforeAll(async () => {
			if (store === "postgres") {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				})) {
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
				}
			}
		});

		afterAll(async () => {
			await close?.();
		});

		beforeEach(async () => {
			if (store === "d1") {
				await close?.();
				sqlite = new DatabaseSync(":memory:");
				close = () => sqlite.close();
				sqlite.exec(
					schemaDdl(
						organizations,
						organizationMembers,
						principalIdentities,
						projects,
						tediObjectives,
						tedis,
					),
				);
				db = createDbClient(
					createD1Facade(sqlite, { onPrepare: (query) => queries.push(query) }),
				);
			} else {
				await db.delete(coreTable(db, projects));
				await db.delete(coreTable(db, organizationMembers));
				await db.delete(coreTable(db, principalIdentities));
				await db.delete(coreTable(db, organizations));
			}
			await db.insert(coreTable(db, organizations)).values([
				{ id: ORG, name: "Acme", slug: "acme", descopeTenantId: TENANT },
				{ id: OTHER_ORG, name: "Canonical", slug: "canonical" },
			]);
			queries.length = 0;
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
			db.insert(coreTable(db, organizationMembers)).values({
				id: MEMBER,
				organizationId: ORG,
				descopeUserId: SUBJECT,
				email: "user@example.test",
				role: "admin",
				customPermissions: ["apps:read"],
				...overrides,
			});

		it("reads live review policy alongside the tenant identity", async () => {
			const projectsTable = coreTable(db, projects);
			await db.insert(projectsTable).values({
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
				.update(projectsTable)
				.set({ metadata: { agentReviewTriage: { tediId: "triage-two" } } })
				.where(eq(projectsTable.id, "private-reviews"));
			expect(
				(await resolve("private-reviews"))?.reviewProject?.project?.metadata,
			).toEqual({ agentReviewTriage: { tediId: "triage-two" } });
			await db
				.delete(projectsTable)
				.where(eq(projectsTable.id, "private-reviews"));
			expect((await resolve("private-reviews"))?.reviewProject).toEqual({
				id: "private-reviews",
				project: undefined,
			});
		});

		if (store === "d1") {
			it("seeks candidate organizations instead of scanning every tenant", async () => {
				await resolve();
				const plan = queries.flatMap((query) =>
					sqlite
						.prepare(`EXPLAIN QUERY PLAN ${query}`)
						.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
						.map((row) => row.detail),
				);
				expect(plan).toContainEqual(
					expect.stringMatching(/^SEARCH organizations\b/),
				);
				expect(plan).not.toContainEqual(
					expect.stringMatching(/^SCAN organizations\b/),
				);
			});
		}

		it.each(["active", "revoked", "other-issuer", "retired"] as const)(
			"preserves canonical organization precedence for a %s mapping",
			async (state) => {
				if (state === "retired") {
					const table = coreTable(db, organizations);
					await db
						.update(table)
						.set({ metadata: { retiredAt: NOW } })
						.where(eq(table.id, OTHER_ORG));
				}
				await db.insert(coreTable(db, principalIdentities)).values({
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

		it("finds membership by canonical user ID when the legacy subject differs", async () => {
			await bindPrincipalIdentity(db, {
				organizationId: null,
				principalType: "user",
				principalId: USER,
				provider: "descope",
				issuer: ISSUER,
				subject: SUBJECT,
			});
			await insertMember({
				userId: USER,
				descopeUserId: "previous-user-subject",
			});

			await expect(resolve()).resolves.toMatchObject({
				canonicalUserId: USER,
				memberId: MEMBER,
				memberUserId: USER,
				memberDescopeUserId: "previous-user-subject",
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
			const membersTable = coreTable(db, organizationMembers);
			const membership = eq(membersTable.id, MEMBER);

			for (const status of ["invited", "deactivated", null] as const) {
				await db.update(membersTable).set({ status }).where(membership);
				await expect(
					resolve(),
					`membership status: ${status}`,
				).resolves.toMatchObject({
					memberIsActive: false,
					memberRole: null,
					memberPermissionOverrides: null,
				});
			}

			await db.update(membersTable).set({ status: "active" }).where(membership);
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
			const orgsTable = coreTable(db, organizations);
			await db
				.update(orgsTable)
				.set({ metadata: { retiredAt: NOW } })
				.where(eq(orgsTable.id, ORG));

			await expect(resolve()).resolves.toBeUndefined();
		});
	});
}
