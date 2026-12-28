import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import type { DbClient } from "../../client";
import { postgresClientView } from "../../core-store/client";
import { organizations } from "../../schema-pg/tables/access";
import {
	billingAccounts,
	billingPlanVersions,
	billingUsageReservations,
} from "../../schema-pg/tables/billing";
import {
	DEFAULT_ORGANIZATION_FEATURES_BY_PLAN,
	type OrganizationFeatures,
} from "../../schema/organizations";
import { createMigratedPostgres } from "../../test/test-postgres";
import { configureAuditDelivery } from "../audit-delivery-context";
import { getOrganizationFeatures } from "../organizations/features";
import {
	getRuntimeEntitlement,
	runtimeEntitlementIsActive,
} from "../runtime-entitlements";
import {
	assignInternalPlan,
	endDueInternalPlans,
	endInternalPlan,
} from "./internal-plan";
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
	await db.insert(organizations).values({
		id: "org-1",
		name: "Example",
		slug: "example",
		features: { os: true, maxTeamMembers: 2 } as OrganizationFeatures,
	});
	await db.insert(billingPlanVersions).values({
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
	await db.insert(billingAccounts).values({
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

describe("complimentary internal plan assignment", () => {
	let fixture: Fixture;
	let close: (() => Promise<void>) | undefined;
	beforeAll(async () => {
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
				DROP TRIGGER IF EXISTS fail_audit ON audit_events;
				DELETE FROM audit_delivery_outbox;
				DELETE FROM audit_events;
				DELETE FROM billing_usage_reservations;
				DELETE FROM billing_accounts;
				DELETE FROM billing_plan_versions;
				DELETE FROM organizations;
			`);
		await seed(fixture.db);
	});

	it.each([true, false])(
		"keeps complimentary access past the first period (account=%s)",
		async (account) => {
			const { db, row } = fixture;
			if (!account) await fixture.exec("DELETE FROM billing_accounts");
			await assignInternalPlan(db, input, actor, now);
			expect(
				await getOrganizationFeatures(db, input.organizationId),
			).toMatchObject({ maxTeamMembers: 50, os: true });
			const entitlement = (await getBillingEntitlement(
				db,
				input.organizationId,
			))!;
			expect(entitlement.account).toMatchObject({
				billingMode: "internal",
				hardSpendLimitMicros: null,
			});
			expect(await row("SELECT actor_id FROM audit_events")).toEqual({
				actor_id: "operator",
			});
			const nextPeriod = "2026-11-18T12:00:01.000Z";
			await rollBillingPeriods(db, nextPeriod);
			const runtime = (await getRuntimeEntitlement(db, input.organizationId))!;
			expect(runtimeEntitlementIsActive(runtime, Date.parse(nextPeriod))).toBe(
				true,
			);
		},
	);

	it("replays without renewing periods or duplicating audit; rejects changed input", async () => {
		const { inAuditScope, row } = fixture;
		await inAuditScope(async (db) => {
			await assignInternalPlan(db, input, actor, now);
			const before = await getBillingEntitlement(db, input.organizationId);
			expect(
				await assignInternalPlan(db, input, actor, "2026-10-19T12:00:00.000Z"),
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
		});
	});

	it.each([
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
		await db.insert(billingUsageReservations).values({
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

	describe("until a date", () => {
		const endsAt = "2026-12-01T00:00:00.000Z";
		const timed = {
			organizationId: "org-1",
			planKey: "solo" as const,
			idempotencyKey: "try-solo-1",
			reason: "Owner tries Solo",
			endsAt,
		};
		const early = {
			organizationId: "org-1",
			assignmentKey: timed.idempotencyKey,
			reason: "Finished trying",
		};
		const count = (action: string) =>
			fixture.row(
				`SELECT CAST(count(*) AS INTEGER) AS n FROM audit_events WHERE action = '${action}'`,
			);

		/** Everything an end puts back: account, metadata and raw features. */
		async function billingState() {
			const { account } = (await getBillingEntitlement(fixture.db, "org-1"))!;
			const {
				entitlementVersion: _version,
				updatedAt: _updatedAt,
				metadata: { lastInternalPlanEnd: _end, ...metadata },
				...columns
			} = account;
			return {
				...columns,
				metadata,
				features: (await fixture.row("SELECT features FROM organizations"))!
					.features,
			};
		}

		beforeEach(async () => {
			await fixture.db.insert(billingPlanVersions).values(
				(["solo", "startup", "agency"] as const).map((planKey) => ({
					id: `${planKey}-1`,
					planKey,
					version: 1,
					status: "active" as const,
					name: planKey,
					includedMonthlyCredits: 100,
					maxTedis: 3,
					maxCronJobsPerTedi: 3,
					maxIterationsPerTask: 8,
					allowOverage: true,
					effectiveAt: "2026-01-01T00:00:00.000Z",
					createdAt: "2026-01-01T00:00:00.000Z",
				})),
			);
			// State a restore has to put back, not reset to defaults.
			await fixture.exec(
				`UPDATE billing_accounts SET included_credits_override = 777, overage_enabled = true, metadata = '{"note": "kept"}'`,
			);
		});

		it.each(["solo", "startup", "agency"] as const)(
			"activates %s and restores the exact previous state at the end date",
			async (planKey) => {
				const { db } = fixture;
				// The trial still has time left when the plan ends.
				await fixture.exec(
					"UPDATE billing_accounts SET period_end = '2026-12-20T00:00:00.000Z'",
				);
				const before = await billingState();
				await assignInternalPlan(db, { ...timed, planKey }, actor, now);
				expect(await billingState()).toMatchObject({
					planVersionId: `${planKey}-1`,
					status: "active",
					billingMode: "internal",
					includedCreditsOverride: null,
					features: {
						...DEFAULT_ORGANIZATION_FEATURES_BY_PLAN[planKey],
						os: true,
					},
				});

				// It renews monthly until the date, never past it.
				await rollBillingPeriods(db, "2026-11-20T00:00:00.000Z");
				const active = async (at: string) =>
					runtimeEntitlementIsActive(
						(await getRuntimeEntitlement(db, "org-1"))!,
						Date.parse(at),
					);
				expect(await active("2026-11-30T23:59:59.999Z")).toBe(true);
				expect(await active(endsAt)).toBe(false);
				expect(
					await endDueInternalPlans(db, "2026-11-30T23:59:59.999Z"),
				).toEqual({ ended: 0, failures: [] });

				expect(await endDueInternalPlans(db, endsAt)).toEqual({
					ended: 1,
					failures: [],
				});
				expect(await billingState()).toEqual(before);
				expect(await active(endsAt)).toBe(true);
				expect(
					await fixture.row(
						"SELECT actor_id, metadata -> 'endedEarly' AS early FROM audit_events WHERE action = 'billing.internal_plan_ended'",
					),
				).toEqual({ actor_id: "billing-cron", early: false });
				expect(await endDueInternalPlans(db, endsAt)).toEqual({
					ended: 0,
					failures: [],
				});
			},
		);

		it("brings back a trial that ended meanwhile as ended", async () => {
			const { db } = fixture;
			const before = await billingState();
			await assignInternalPlan(db, timed, actor, now);
			await endDueInternalPlans(db, endsAt);
			expect(await billingState()).toEqual(before);
			expect(
				runtimeEntitlementIsActive(
					(await getRuntimeEntitlement(db, "org-1"))!,
					Date.parse(endsAt),
				),
			).toBe(false);
			expect(await rollBillingPeriods(db, endsAt)).toEqual({
				renewed: 0,
				suspendedTrials: 1,
			});
			expect(await billingState()).toEqual({ ...before, status: "suspended" });
		});

		it("brings back an already suspended trial as suspended", async () => {
			const { db, exec } = fixture;
			await exec(
				"UPDATE billing_accounts SET status = 'suspended', period_start = '2026-09-01T00:00:00.000Z', period_end = '2026-09-15T00:00:00.000Z'",
			);
			const before = await billingState();
			await assignInternalPlan(db, timed, actor, now);
			await endDueInternalPlans(db, endsAt);
			await rollBillingPeriods(db, endsAt);
			expect(await billingState()).toEqual(before);
		});

		it("ends early once, with its own audit row, and cannot be replayed", async () => {
			const { db } = fixture;
			await assignInternalPlan(db, input, actor, now);
			// The state to return to is itself a complimentary plan.
			const before = await billingState();
			await assignInternalPlan(db, timed, actor, now);
			const soon = "2026-10-20T00:00:00.000Z";
			await expect(
				endInternalPlan(
					db,
					{ ...early, assignmentKey: input.idempotencyKey },
					actor,
					soon,
				),
			).rejects.toThrow(/No plan with an end date/);
			expect(await endInternalPlan(db, early, actor, soon)).toEqual({
				alreadyEnded: false,
			});
			const after = await billingState();
			expect(after).toEqual(before);
			expect(await endInternalPlan(db, early, actor, soon)).toEqual({
				alreadyEnded: true,
			});
			expect(await assignInternalPlan(db, timed, actor, soon)).toEqual({
				alreadyAssigned: true,
			});
			expect(await endDueInternalPlans(db, endsAt)).toEqual({
				ended: 0,
				failures: [],
			});
			expect(await billingState()).toEqual(after);
			expect(await count("billing.internal_plan_ended")).toEqual({ n: 1 });
		});

		it("refuses a second plan while one is running", async () => {
			const { db } = fixture;
			await assignInternalPlan(db, timed, actor, now);
			const running = await billingState();
			await expect(assignInternalPlan(db, input, actor, now)).rejects.toThrow(
				/end assignment try-solo-1 first/,
			);
			expect(await billingState()).toEqual(running);
		});

		it("refuses an end date without a billing account to return to", async () => {
			const { db, exec, row } = fixture;
			await exec("DELETE FROM billing_accounts");
			await expect(assignInternalPlan(db, timed, actor, now)).rejects.toThrow(
				/no plan to return to/,
			);
			expect(await row("SELECT 1 FROM billing_accounts")).toBeUndefined();
		});

		it("waits for a live reservation and ends on a later tick", async () => {
			const { db } = fixture;
			await assignInternalPlan(db, timed, actor, now);
			const running = await billingState();
			await db.insert(billingUsageReservations).values({
				id: "reservation",
				organizationId: "org-1",
				planVersionId: "solo-1",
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
				expiresAt: "2026-12-01T00:05:00.000Z",
				createdAt: now,
				updatedAt: now,
			});
			expect(await endDueInternalPlans(db, endsAt)).toMatchObject({
				ended: 0,
				failures: [{ organizationId: "org-1" }],
			});
			expect(await billingState()).toEqual(running);
			expect(await endDueInternalPlans(db, "2026-12-01T00:15:00.000Z")).toEqual(
				{
					ended: 1,
					failures: [],
				},
			);
		});

		it("rolls the end back if its audit row fails", async () => {
			const { db, failAuditInserts } = fixture;
			await assignInternalPlan(db, timed, actor, now);
			const running = await billingState();
			await failAuditInserts();
			await expect(endInternalPlan(db, early, actor, now)).rejects.toThrow(
				/audit unavailable/,
			);
			expect(await billingState()).toEqual(running);
		});

		it("leaves a subscription that lands while the plan is ending", async () => {
			const { db, exec } = fixture;
			await assignInternalPlan(db, timed, actor, now);
			const originalBatch = db.batch.bind(db);
			db.batch = (async (statements: Parameters<typeof db.batch>[0]) => {
				// What the webhook writes: its own plan, features and metadata.
				await exec(
					`UPDATE billing_accounts SET plan_version_id = 'agency-1', billing_mode = 'stripe', stripe_customer_id = 'cus', stripe_subscription_id = 'sub', entitlement_version = entitlement_version + 1, metadata = '{}';
					UPDATE organizations SET features = '{"os": true, "maxTeamMembers": 200}'`,
				);
				return [...(await originalBatch(statements))];
			}) as typeof db.batch;
			try {
				expect(await endDueInternalPlans(db, endsAt)).toMatchObject({
					ended: 0,
					failures: [{ organizationId: "org-1" }],
				});
			} finally {
				db.batch = originalBatch;
			}
			expect(await billingState()).toMatchObject({
				planVersionId: "agency-1",
				billingMode: "stripe",
				stripeSubscriptionId: "sub",
				features: { os: true, maxTeamMembers: 200 },
			});
			expect(await count("billing.internal_plan_ended")).toEqual({ n: 0 });
		});
	});
});
