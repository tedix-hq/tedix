import { withCoreStore } from "../../core-store/scope";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable, postgresClientView } from "../../core-store/client";
import { billingAccounts, billingPlanVersions } from "../../schema/billing";
import { billingUsageReservations } from "../../schema/billing-usage";
import {
	organizations,
	type OrganizationFeatures,
} from "../../schema/organizations";
import { organizationMembers } from "../../schema/organization-members";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { configureAuditDelivery } from "../audit-delivery-context";
import { getOrganizationFeatures } from "../organizations/features";
import {
	getRuntimeEntitlement,
	runtimeEntitlementIsActive,
} from "../runtime-entitlements";
import { assignInternalPlan } from "./internal-plan";
import { rollBillingPeriods } from "./billing-periods";
import { getBillingEntitlement } from "./entitlements";

const actor = { id: "operator", type: "user" };
const now = "2026-10-18T12:00:00.000Z";
const input = {
	organizationId: "org-1",
	planKey: "enterprise" as const,
	idempotencyKey: "complimentary-v1",
	reason: "Owner authorized internal workspace",
};

interface Fixture {
	db: DbClient;
	exec(sql: string): Promise<unknown>;
	row(sql: string): Promise<Record<string, unknown> | undefined>;
	/** Run `fn` with audit writes queued on the delivery outbox, as entrypoints do. */
	inAuditScope<T>(fn: (db: DbClient) => Promise<T>): Promise<T>;
	failAuditInserts(): Promise<unknown>;
}

async function seed(db: DbClient) {
	await db.insert(coreTable(db, organizations)).values({
		id: "org-1",
		name: "Example",
		slug: "example",
		features: { os: true, maxTeamMembers: 2 } as OrganizationFeatures,
	});
	await db.insert(coreTable(db, billingPlanVersions)).values({
		id: "enterprise-1",
		planKey: "enterprise",
		version: 1,
		status: "active",
		name: "Enterprise",
		includedMonthlyCredits: 100000,
		maxTedis: 25,
		maxCronJobsPerTedi: 50,
		maxIterationsPerTask: 64,
		allowOverage: true,
		effectiveAt: "2026-01-01T00:00:00.000Z",
		createdAt: "2026-01-01T00:00:00.000Z",
	});
	await db.insert(coreTable(db, organizationMembers)).values({
		id: "invite-1",
		organizationId: "org-1",
		descopeUserId: "pending:invite-1",
		email: "admin@example.test",
		role: "admin",
		status: "invited",
	});
	await db.insert(coreTable(db, billingAccounts)).values({
		organizationId: "org-1",
		planVersionId: "enterprise-1",
		status: "trial",
		billingMode: "trial",
		hardSpendLimitMicros: 5000,
		periodStart: "2026-10-18T11:00:00.000Z",
		periodEnd: "2026-11-18T11:00:00.000Z",
		entitlementVersion: 4,
		createdAt: now,
		updatedAt: now,
	});
}

async function expectTrialUnchanged({ db, row }: Fixture) {
	expect(
		(await getBillingEntitlement(db, input.organizationId))?.account
			.billingMode,
	).toBe("trial");
	expect(await getOrganizationFeatures(db, input.organizationId)).toMatchObject(
		{ maxTeamMembers: 2 },
	);
	expect(await row("SELECT id FROM audit_events LIMIT 1")).toBeUndefined();
}

for (const store of ["d1", "postgres"] as const)
	describe(`complimentary internal plan assignment on ${store}`, () => {
		let fixture: Fixture;
		let close: (() => Promise<void>) | undefined;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				const db = createDbClient(createD1Facade(sqlite));
				fixture = {
					db,
					exec: async (sql) => sqlite.exec(sql),
					row: async (sql) =>
						sqlite.prepare(sql).get() as Record<string, unknown>,
					inAuditScope: (fn) => withCoreStore({ DB: db.$client }, () => fn(db)),
					failAuditInserts: async () =>
						sqlite.exec(
							"CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;",
						),
				};
				return;
			}
			const pg = await createMigratedPostgres();
			close = pg.close;
			fixture = {
				db: pg.db,
				exec: (sql) => pg.engine.exec(sql),
				row: async (sql) =>
					(await pg.engine.query<Record<string, unknown>>(sql)).rows[0],
				inAuditScope: (fn) => {
					const scoped = postgresClientView(pg.db);
					configureAuditDelivery(scoped, {});
					return fn(scoped);
				},
				failAuditInserts: () =>
					pg.engine.exec(`
							CREATE OR REPLACE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$;
							CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_audit();
						`),
			};
		}, 60000);
		afterAll(() => close?.());
		beforeEach(async () => {
			await fixture.exec(`
				DROP TRIGGER IF EXISTS fail_audit${store === "postgres" ? " ON audit_events" : ""};
				DELETE FROM audit_delivery_outbox;
				DELETE FROM audit_events;
				DELETE FROM billing_usage_reservations;
				DELETE FROM organization_members;
				DELETE FROM billing_accounts;
				DELETE FROM billing_plan_versions;
				DELETE FROM organizations;
			`);
			await seed(fixture.db);
		});

		it.each([true, false])(
			"updates both entitlement layers and keeps invitations (account=%s)",
			async (account) => {
				const { db, row } = fixture;
				if (!account) await fixture.exec("DELETE FROM billing_accounts");
				await assignInternalPlan(db, input, actor, now);
				expect(
					await getOrganizationFeatures(db, input.organizationId),
				).toMatchObject({
					maxTeamMembers: 50,
					maxApps: 50,
					maxCmsSites: 25,
					os: true,
				});
				const entitlement = (await getBillingEntitlement(
					db,
					input.organizationId,
				))!;
				expect(entitlement.account).toMatchObject({
					billingMode: "internal",
					status: "active",
					hardSpendLimitMicros: null,
				});
				expect(
					await row(
						"SELECT status FROM organization_members WHERE id = 'invite-1'",
					),
				).toMatchObject({
					status: "invited",
				});
				expect(
					await row("SELECT actor_id, action FROM audit_events"),
				).toMatchObject({
					actor_id: "operator",
					action: "billing.internal_plan_assigned",
				});
				const nextPeriod = "2026-11-18T12:00:01.000Z";
				await rollBillingPeriods(db, nextPeriod);
				const runtime = (await getRuntimeEntitlement(
					db,
					input.organizationId,
				))!;
				expect(runtime.profile.key).toBe("enterprise");
				expect(
					runtimeEntitlementIsActive(runtime, Date.parse(nextPeriod)),
				).toBe(true);
			},
		);

		it("replays without renewing periods or duplicating audit; rejects changed input", async () => {
			const { inAuditScope, row } = fixture;
			await inAuditScope(async (db) => {
				await assignInternalPlan(db, input, actor, now);
				const before = await getBillingEntitlement(db, input.organizationId);
				expect(
					await assignInternalPlan(
						db,
						input,
						actor,
						"2026-10-19T12:00:00.000Z",
					),
				).toEqual({ alreadyAssigned: true });
				expect(await getBillingEntitlement(db, input.organizationId)).toEqual(
					before,
				);
				expect(
					await row(
						"SELECT CAST(count(*) AS INTEGER) AS n FROM audit_delivery_outbox",
					),
				).toMatchObject({ n: 1 });
				await expect(
					assignInternalPlan(db, { ...input, reason: "changed" }, actor, now),
				).rejects.toThrow(/different input/);
				expect(
					await row("SELECT CAST(count(*) AS INTEGER) AS n FROM audit_events"),
				).toEqual({ n: 0 });
			});
		});

		it.each([
			"billing_mode = 'stripe'",
			"billing_mode = 'invoice'",
			"stripe_customer_id = 'customer'",
			"stripe_subscription_id = 'subscription'",
		])("refuses externally billed account: %s", async (setting) => {
			const { db, exec } = fixture;
			await exec(`UPDATE billing_accounts SET ${setting}`);
			await expect(assignInternalPlan(db, input, actor, now)).rejects.toThrow(
				/externally billed/,
			);
			expect(
				await getOrganizationFeatures(db, input.organizationId),
			).toMatchObject({ maxTeamMembers: 2 });
		});

		it("rolls back account and features if audit persistence fails", async () => {
			const { db, failAuditInserts } = fixture;
			await failAuditInserts();
			await expect(assignInternalPlan(db, input, actor, now)).rejects.toThrow(
				/audit unavailable/,
			);
			await expectTrialUnchanged(fixture);
		});

		it("refuses a plan change while inference reservations are live", async () => {
			const { db } = fixture;
			await db.insert(coreTable(db, billingUsageReservations)).values({
				id: "reservation",
				organizationId: "org-1",
				planVersionId: "enterprise-1",
				status: "reserved",
				source: "operator",
				provider: "provider",
				model: "model",
				estimatedInputTokens: 100,
				estimatedOutputTokens: 10,
				estimatedChargeMicros: 0,
				periodStart: now,
				periodEnd: "2026-11-18T12:00:00.000Z",
				idempotencyKey: "reservation-key",
				expiresAt: "2026-10-18T12:05:00.000Z",
				createdAt: now,
				updatedAt: now,
			});
			await expect(assignInternalPlan(db, input, actor, now)).rejects.toThrow(
				/in-flight reservations/,
			);
			await expectTrialUnchanged(fixture);
		});

		it("does not alter features when account CAS loses a race", async () => {
			const { db, exec } = fixture;
			const originalBatch = db.batch.bind(db);
			db.batch = (async (statements: Parameters<typeof db.batch>[0]) => {
				await exec(
					"UPDATE billing_accounts SET entitlement_version = entitlement_version + 1",
				);
				return [...(await originalBatch(statements))];
			}) as typeof db.batch;
			try {
				await expect(assignInternalPlan(db, input, actor, now)).rejects.toThrow(
					/changed/,
				);
			} finally {
				db.batch = originalBatch;
			}
			await expectTrialUnchanged(fixture);
		});
	});
