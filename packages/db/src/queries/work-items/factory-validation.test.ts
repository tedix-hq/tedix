import { eq } from "drizzle-orm";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import type { DbQueryClient } from "../../query-client";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	requireActivePrincipal,
	requireExternalSession,
	requireProject,
	requireWorkCase,
	requireWorkItem,
	WorkControlError,
} from "./factory-validation";
import {
	organizationMembers,
	organizations,
} from "../../schema-pg/tables/access";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema-pg/tables/external-agents";
import { tedis } from "../../schema-pg/tables/tedis";
import { projects, workCases, workItems } from "../../schema-pg/tables/work";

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

describe("factory-validation on Postgres", () => {
	let db: DbQueryClient;
	let close: () => void | Promise<void>;

	beforeAll(async () => {
		({ db, close } = await createMigratedPostgres());
		await db.insert(organizations).values([
			{ id: ORG, name: "Fixture Org", slug: "fixture-org" },
			{ id: OTHER_ORG, name: "Other Org", slug: "other-org" },
		]);
	}, 30_000);

	beforeEach(async () => {
		await db.delete(externalAgentSessions);
		await db.delete(externalAgentPrincipals);
		await db.delete(organizationMembers);
		await db.delete(tedis);
		await db.delete(workItems);
		await db.delete(workCases);
		await db.delete(projects);
	});

	afterAll(async () => {
		await close?.();
	});

	const seedMember = (
		organizationId: string,
		userId: string,
		status: "active" | "deactivated",
	) =>
		db.insert(organizationMembers).values({
			id: `membership-${userId}`,
			organizationId,
			userId,
			email: "member@example.test",
			status,
		});

	const seedExternalPrincipal = (
		organizationId: string,
		status: "active" | "suspended",
	) =>
		db.insert(externalAgentPrincipals).values({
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
				db.insert(tedis).values({
					runtimeProfileId: "fixture-runtime",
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
			if (scenario === "active") await expect(result).resolves.toBeUndefined();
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
				await db.insert(externalAgentSessions).values({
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
			if (scenario === "active") await expect(result).resolves.toBeUndefined();
			else await expectControlError(result, "INVALID_PRINCIPAL");
		});
	});

	describe.each([
		{
			name: "Work Item",
			require: requireWorkItem,
			seedInactive: () =>
				db.insert(workItems).values({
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
				db.insert(projects).values({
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
				await db.insert(workCases).values({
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
					.update(workCases)
					.set({
						stage: "closed",
						closedAt: NOW,
						proofRef: "fixture:proof",
						updatedAt: NOW,
						version: 2,
					})
					.where(eq(workCases.id, "entity"));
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
});
