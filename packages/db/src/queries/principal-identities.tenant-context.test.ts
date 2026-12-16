import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { OrganizationMetadata } from "@tedix/api-contract/schemas/organization-metadata";
import { eq } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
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
const USER = "00000000-0000-4000-8000-000000000002";
const ISSUER = "https://auth.example.test/P-project";
const TENANT = "org_acme";
const SUBJECT = "user-1";
const NOW = "2026-08-30T00:00:00.000Z";

function setupSqlite(plans: string[] = []) {
	const sqlite = new DatabaseSync(":memory:");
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
	return {
		db: createDbClient(
			createD1Facade({
				prepare(query) {
					plans.push(
						...sqlite
							.prepare(`EXPLAIN QUERY PLAN ${query}`)
							.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
							.map((row) => String(row.detail)),
					);
					return sqlite.prepare(query);
				},
				exec: (query) => sqlite.exec(query),
			}),
		),
		close: () => sqlite.close(),
	};
}

for (const store of ["d1", "postgres"] as const) {
	describe(`user tenant identity context: ${store}`, () => {
		let db: DbClient;
		let close: (() => void | Promise<void>) | undefined;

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
				const fixture = setupSqlite();
				db = fixture.db;
				close = fixture.close;
			} else {
				await db.delete(coreTable(db, projects));
				await db.delete(coreTable(db, organizationMembers));
				await db.delete(coreTable(db, principalIdentities));
				await db.delete(coreTable(db, organizations));
			}
			await db.insert(coreTable(db, organizations)).values({
				id: ORG,
				name: "Acme",
				slug: "acme",
				descopeTenantId: TENANT,
				createdAt: NOW,
				updatedAt: NOW,
			});
		});

		const resolve = (reviewProjectId?: string) =>
			resolveUserTenantIdentityContext(db, {
				reviewProjectId,
				organizationIdentity: {
					provider: "Descope",
					issuer: `${ISSUER}/`,
					subject: TENANT,
				},
				userIdentity: {
					provider: "Descope",
					issuer: `${ISSUER}/`,
					subject: SUBJECT,
				},
			});

		it("batches the live review policy with identity and observes subsequent changes", async () => {
			const projectsTable = coreTable(db, projects);
			await db.insert(projectsTable).values({
				id: "private-reviews",
				orgId: ORG,
				key: "REV",
				name: "Reviews",
				createdAt: NOW,
				metadata: { agentReviewTriage: { tediId: "triage-one" } },
			});
			const batch = vi.spyOn(db, "batch");
			let first: Awaited<ReturnType<typeof resolve>>;
			try {
				first = await resolve("private-reviews");
				expect(batch).toHaveBeenCalledTimes(1);
				expect(batch.mock.calls[0]?.[0]).toHaveLength(2);
			} finally {
				batch.mockRestore();
			}
			expect(first?.organizationId).toBe(ORG);
			expect(first?.reviewProject?.project?.metadata).toEqual({
				agentReviewTriage: { tediId: "triage-one" },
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
				const plans: string[] = [];
				const fixture = setupSqlite(plans);
				try {
					await fixture.db.insert(organizations).values({
						id: ORG,
						name: "Acme",
						slug: "acme",
						descopeTenantId: TENANT,
					});
					plans.length = 0;
					expect(
						(
							await resolveUserTenantIdentityContext(fixture.db, {
								organizationIdentity: {
									provider: "Descope",
									issuer: `${ISSUER}/`,
									subject: TENANT,
								},
								userIdentity: {
									provider: "Descope",
									issuer: `${ISSUER}/`,
									subject: SUBJECT,
								},
							})
						)?.organizationId,
					).toBe(ORG);
					expect(plans.some((plan) => /^SCAN organizations\b/.test(plan))).toBe(
						false,
					);
					expect(plans).toContainEqual(
						expect.stringMatching(
							/^SEARCH organizations USING INDEX .*\(id=\?\)/,
						),
					);
					expect(plans).toContainEqual(
						expect.stringMatching(/SEARCH .* USING .*\(descope_tenant_id=\?\)/),
					);
					expect(plans).toContainEqual(
						expect.stringMatching(
							/SEARCH .* USING .*\(provider=\? AND issuer=\? AND subject=\?\)/,
						),
					);
				} finally {
					fixture.close();
				}
			});
		}

		it.each(["active", "revoked", "other-issuer", "retired"] as const)(
			"preserves canonical organization precedence for a %s mapping",
			async (state) => {
				await db.insert(coreTable(db, organizations)).values({
					id: "canonical-org",
					name: "Canonical",
					slug: "canonical",
					metadata:
						state === "retired"
							? ({ retiredAt: NOW } as OrganizationMetadata)
							: null,
				});
				await db.insert(coreTable(db, principalIdentities)).values({
					id: "tenant-mapping",
					organizationId: "canonical-org",
					principalType: "organization",
					principalId: "canonical-org",
					provider: "descope",
					issuer:
						state === "other-issuer" ? "https://other.example.test" : ISSUER,
					subject: TENANT,
					status: state === "revoked" ? "revoked" : "active",
				});
				expect((await resolve())?.organizationId).toBe(
					state === "active" ? "canonical-org" : ORG,
				);
			},
		);

		it("returns canonical organization, user, and membership authority in one read", async () => {
			await bindPrincipalIdentity(db, {
				organizationId: ORG,
				principalType: "organization",
				principalId: ORG,
				provider: "descope",
				issuer: ISSUER,
				subject: TENANT,
			});
			await bindPrincipalIdentity(db, {
				organizationId: null,
				principalType: "user",
				principalId: USER,
				provider: "descope",
				issuer: ISSUER,
				subject: SUBJECT,
			});
			await db.insert(coreTable(db, organizationMembers)).values({
				id: "00000000-0000-4000-8000-000000000003",
				organizationId: ORG,
				userId: USER,
				descopeUserId: SUBJECT,
				email: "user@example.test",
				role: "admin",
				customPermissions: ["apps:read"],
			});

			await expect(resolve()).resolves.toEqual({
				organizationId: ORG,
				canonicalUserId: USER,
				memberId: "00000000-0000-4000-8000-000000000003",
				memberUserId: USER,
				memberDescopeUserId: SUBJECT,
				memberIsActive: true,
				memberKind: "human",
				memberRole: "admin",
				memberPermissionOverrides: ["apps:read"],
			});
		});

		it.each(["human", "external_agent", "browser_agent"] as const)(
			"keeps the read-only Descope compatibility fallback for %s",
			async (kind) => {
				await db.insert(coreTable(db, organizationMembers)).values({
					id: "00000000-0000-4000-8000-000000000004",
					organizationId: ORG,
					descopeUserId: SUBJECT,
					email: "legacy@example.test",
					kind,
					role: "member",
				});

				await expect(resolve()).resolves.toEqual({
					organizationId: ORG,
					canonicalUserId: null,
					memberId: "00000000-0000-4000-8000-000000000004",
					memberUserId: null,
					memberDescopeUserId: SUBJECT,
					memberIsActive: true,
					memberKind: kind,
					memberRole: "member",
					memberPermissionOverrides: null,
				});
			},
		);

		it.each(["deactivated", "invited", null] as const)(
			"removes authority for a %s membership and restores it on reactivation",
			async (status) => {
				const membersTable = coreTable(db, organizationMembers);
				await db.insert(membersTable).values({
					id: "00000000-0000-4000-8000-000000000005",
					organizationId: ORG,
					descopeUserId: SUBJECT,
					email: "admin@example.test",
					role: "admin",
					customPermissions: ["apps:delete"],
					status,
				});

				await expect(resolve()).resolves.toMatchObject({
					organizationId: ORG,
					memberIsActive: false,
					memberRole: null,
					memberPermissionOverrides: null,
				});

				await db
					.update(membersTable)
					.set({ status: "active" })
					.where(eq(membersTable.organizationId, ORG));

				await expect(resolve()).resolves.toMatchObject({
					memberIsActive: true,
					memberRole: "admin",
					memberPermissionOverrides: ["apps:delete"],
				});
			},
		);

		it("returns organization context without inventing membership authority", async () => {
			await expect(resolve()).resolves.toEqual({
				organizationId: ORG,
				canonicalUserId: null,
				memberId: null,
				memberUserId: null,
				memberDescopeUserId: null,
				memberIsActive: null,
				memberKind: null,
				memberRole: null,
				memberPermissionOverrides: null,
			});
		});

		it("does not resolve retired organizations", async () => {
			const orgsTable = coreTable(db, organizations);
			await db
				.update(orgsTable)
				.set({ metadata: { retiredAt: NOW } as OrganizationMetadata })
				.where(eq(orgsTable.id, ORG));

			await expect(resolve()).resolves.toBeUndefined();
		});
	});
}
