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
import { coreTable } from "../../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema/external-agent-identity";
import { organizationMembers } from "../../schema/organization-members";
import { organizations } from "../../schema/organizations";
import { projects } from "../../schema/projects";
import { tedis } from "../../schema/tedis";
import { workCases } from "../../schema/work-cases";
import { workItems } from "../../schema/work-items";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createPGliteFacade } from "../../test/pglite-facade";
import {
	requireActivePrincipal,
	requireExternalSession,
	requireProject,
	requireWorkCase,
	requireWorkItem,
	WorkControlError,
} from "./factory-validation";

const ORG = "org-fixture";
const OTHER_ORG = "org-other";
const NOW = "2026-10-20T12:00:00.000Z";

async function expectControlError(
	result: Promise<unknown>,
	code: WorkControlError["code"],
) {
	await expect(result).rejects.toBeInstanceOf(WorkControlError);
	await expect(result).rejects.toMatchObject({ code });
}

describe.each(["d1", "postgres"] as const)(
	"factory-validation (%s)",
	(store) => {
		let db: DbQueryClient;
		let close: () => void | Promise<void>;

		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbQueryClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			await db.insert(coreTable(db, organizations)).values([
				{ id: ORG, name: "Fixture Org", slug: "fixture-org" },
				{ id: OTHER_ORG, name: "Other Org", slug: "other-org" },
			]);
		}, 30_000);

		beforeEach(async () => {
			await db.delete(coreTable(db, externalAgentSessions));
			await db.delete(coreTable(db, externalAgentPrincipals));
			await db.delete(coreTable(db, organizationMembers));
			await db.delete(coreTable(db, tedis));
			await db.delete(coreTable(db, workItems));
			await db.delete(coreTable(db, workCases));
			await db.delete(coreTable(db, projects));
		});

		afterAll(async () => {
			await close?.();
		});

		const seedMember = (
			organizationId: string,
			userId: string,
			status: "active" | "deactivated",
		) =>
			db.insert(coreTable(db, organizationMembers)).values({
				id: `membership-${userId}`,
				organizationId,
				userId,
				descopeUserId: "provider-subject",
				email: "member@example.test",
				status,
			});

		const seedExternalPrincipal = (
			organizationId: string,
			status: "active" | "suspended",
		) =>
			db.insert(coreTable(db, externalAgentPrincipals)).values({
				id: "principal",
				organizationId,
				key: "fixture-executor",
				displayName: "Fixture executor",
				status,
				credentialBindingType: "api_key",
				credentialBindingId: "fixture-binding",
				createdByType: "user",
				createdById: "fixture-owner",
			});

		describe("requireActivePrincipal", () => {
			const seeds = {
				user: (organizationId: string, inactive: boolean) =>
					seedMember(
						organizationId,
						"principal",
						inactive ? "deactivated" : "active",
					),
				tedi: (organizationId: string, inactive: boolean) =>
					db.insert(coreTable(db, tedis)).values({
						id: "principal",
						organizationId,
						name: "Fixture worker",
						slug: "fixture-worker",
						retiredAt: inactive ? NOW : null,
					}),
				external_agent: (organizationId: string, inactive: boolean) =>
					seedExternalPrincipal(
						organizationId,
						inactive ? "suspended" : "active",
					),
			};
			const scenarios = [
				"active",
				"missing",
				"wrong organization",
				"inactive",
			] as const;

			it.each(
				(["user", "tedi", "external_agent"] as const).flatMap((type) =>
					scenarios.map((scenario) => [type, scenario] as const),
				),
			)("checks %s principal: %s", async (type, scenario) => {
				if (scenario !== "missing")
					await seeds[type](
						scenario === "wrong organization" ? OTHER_ORG : ORG,
						scenario === "inactive",
					);
				const result = requireActivePrincipal(db, {
					orgId: ORG,
					type,
					id: "principal",
				});
				if (scenario === "active")
					await expect(result).resolves.toBeUndefined();
				else await expectControlError(result, "INVALID_PRINCIPAL");
			});

			it("rejects a provider subject used as the canonical user id", async () => {
				await seedMember(ORG, "canonical-user", "active");
				await expectControlError(
					requireActivePrincipal(db, {
						orgId: ORG,
						type: "user",
						id: "provider-subject",
					}),
					"INVALID_PRINCIPAL",
				);
			});

			it("accepts only the canonical system id, without a database principal", async () => {
				await expect(
					requireActivePrincipal(db, {
						orgId: ORG,
						type: "system",
						id: "tedix",
					}),
				).resolves.toBeUndefined();
				await expectControlError(
					requireActivePrincipal(db, {
						orgId: ORG,
						type: "system",
						id: "other-system",
					}),
					"INVALID_PRINCIPAL",
				);
			});
		});

		describe("requireExternalSession", () => {
			it.each([
				"active",
				"missing",
				"wrong organization",
				"wrong principal",
				"wrong session id",
				"wrong session key",
				"ended",
			] as const)("checks %s session fence", async (scenario) => {
				if (scenario !== "missing") {
					await seedExternalPrincipal(ORG, "active");
					await db.insert(coreTable(db, externalAgentSessions)).values({
						id: "session",
						organizationId: ORG,
						principalId: "principal",
						externalSessionKey: "fixture:session",
						harness: "fixture",
						harnessVersion: "1.0.0",
						modelProvider: "fixture",
						modelId: "fixture-model",
						modelVersion: "1.0.0",
						identitySource: "native",
						startedAt: NOW,
						lastSeenAt: NOW,
						status: scenario === "ended" ? "ended" : "active",
						endedAt: scenario === "ended" ? NOW : null,
					});
				}
				const result = requireExternalSession(db, {
					orgId: scenario === "wrong organization" ? OTHER_ORG : ORG,
					principalId:
						scenario === "wrong principal" ? "other-principal" : "principal",
					sessionId:
						scenario === "wrong session id" ? "other-session" : "session",
					externalSessionKey:
						scenario === "wrong session key"
							? "fixture:other"
							: "fixture:session",
				});
				if (scenario === "active")
					await expect(result).resolves.toBeUndefined();
				else await expectControlError(result, "INVALID_PRINCIPAL");
			});
		});

		describe.each([
			{
				name: "Work Item",
				require: requireWorkItem,
				seedInactive: () =>
					db.insert(coreTable(db, workItems)).values({
						id: "entity",
						orgId: ORG,
						title: "Fixture work",
						createdAt: NOW,
						disposition: "cancelled",
						cancelledAt: NOW,
						admissionSpecRevision: "spec-fixture",
						metadata: { lane: "shared" },
					}),
			},
			{
				name: "project",
				require: requireProject,
				seedInactive: () =>
					db.insert(coreTable(db, projects)).values({
						id: "entity",
						orgId: ORG,
						key: "FIXTURE",
						name: "Fixture project",
						createdAt: NOW,
						status: "archived",
						archivedAt: NOW,
					}),
			},
			{
				name: "case",
				require: requireWorkCase,
				seedInactive: async () => {
					const cases = coreTable(db, workCases);
					await db.insert(cases).values({
						id: "entity",
						orgId: ORG,
						title: "Fixture case",
						kind: "fixture",
						accountableOwnerType: "system",
						accountableOwnerId: "tedix",
						openedAt: NOW,
						createdAt: NOW,
						stage: "executing",
					});
					// A case cannot start closed, so close it the way callers do.
					await db
						.update(cases)
						.set({
							stage: "closed",
							closedAt: NOW,
							proofRef: "fixture:proof",
							updatedAt: NOW,
							version: 2,
						})
						.where(eq(cases.id, "entity"));
				},
			},
		])("require $name", ({ name, require, seedInactive }) => {
			it("returns inactive rows because lifecycle admission belongs to callers", async () => {
				await seedInactive();
				const row = await require(db, ORG, "entity");
				expect(row).toMatchObject({ id: "entity", orgId: ORG, createdAt: NOW });
				if (name === "Work Item")
					expect(row).toMatchObject({ metadata: { lane: "shared" } });
			});

			it("rejects a missing id or another organization with NOT_FOUND", async () => {
				await seedInactive();
				await expectControlError(require(db, ORG, "missing"), "NOT_FOUND");
				await expectControlError(require(db, OTHER_ORG, "entity"), "NOT_FOUND");
			});
		});
	},
);
