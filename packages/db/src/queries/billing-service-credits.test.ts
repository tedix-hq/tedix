import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import type { DbClient } from "../client";
import { getCreditPoolSnapshot } from "./billing/credit-pool";
import { setBillingServiceCreditControls } from "./billing-service-credits/controls";
import { reserveBillingServiceCredits } from "./billing-service-credits/reservations";
import { settleBillingServiceCreditUsage } from "./billing-service-credits/settlement";

const NOW = "2026-07-30T02:30:00.000Z";
const PERIOD_START = "2026-07-01T00:00:00.000Z";
const PERIOD_END = "2026-08-01T00:00:00.000Z";

async function setup() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO billing_plan_versions (
			id, plan_key, version, status, name, currency, monthly_price_micros,
			annual_price_micros, max_tedis, max_cron_jobs_per_tedi,
			max_iterations_per_task, allow_overage, included_monthly_credits,
			metadata, effective_at, created_at
		) VALUES (
			'growth-v2', 'growth', 2, 'active', 'Growth', 'eur', 200000000,
			2000000000, 1, 10, 16, true, 10, '{}', '2026-07-27T00:00:00.000Z', '${NOW}'
		);
		INSERT INTO billing_service_rate_cards (
			id, service_key, operation_key, version, status, provider,
			provider_endpoint, credit_cost, customer_value_micros,
			provider_cost_ceiling_micros, effective_at, metadata, created_at
		) VALUES (
			'seo-research-keywords-v1', 'seo', 'research_keywords', 1, 'active',
			'dataforseo', '/v3/dataforseo_labs/google/keyword_suggestions/live',
			4, 10000, 30000, '2026-07-30T04:00:00+02:00', '{}', '${NOW}'
		);
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'One', 'one');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1', 'org-1', 'One', 'one');
		INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode,
			period_start, period_end, created_at, updated_at
		) VALUES (
			'org-1', 'growth-v2', 'active', 'stripe',
			'${PERIOD_START}', '${PERIOD_END}', '${NOW}', '${NOW}'
		);
	`);
	return fixture;
}

async function reserve(
	db: DbClient,
	overrides: Partial<Parameters<typeof reserveBillingServiceCredits>[1]> = {},
) {
	return reserveBillingServiceCredits(db, {
		id: "reservation-1",
		organizationId: "org-1",
		tediId: "tedi-1",
		serviceKey: "seo",
		operationKey: "research_keywords",
		idempotencyKey: "seo-request-123",
		expiresAt: "2026-07-30T02:40:00.000Z",
		now: NOW,
		...overrides,
	});
}

function settle(
	db: DbClient,
	overrides: Partial<
		Parameters<typeof settleBillingServiceCreditUsage>[1]
	> = {},
) {
	return settleBillingServiceCreditUsage(db, {
		id: "usage-1",
		reservationId: "reservation-1",
		organizationId: "org-1",
		tediId: "tedi-1",
		providerUsageId: "dataforseo:task-1",
		provider: "dataforseo",
		model: "/v3/dataforseo_labs/google/keyword_suggestions/live",
		providerCostMicros: 12_500,
		providerCostQuality: "provider_reported",
		providerSucceeded: true,
		occurredAt: NOW,
		now: NOW,
		...overrides,
	});
}

describe("managed service credits", () => {
	it("replays a reservation without a second hold and refuses one past the shared pool", async () => {
		const { db } = await setup();
		const metadata = { nested: { enabled: true } };
		expect(await reserve(db, { tediId: null, metadata })).toMatchObject({
			allowed: true,
			replayed: false,
			reservation: {
				creditsReserved: 4,
				customerValueMicros: 40_000,
				metadata,
			},
		});
		expect(await reserve(db, { id: "replay", tediId: null })).toMatchObject({
			allowed: true,
			replayed: true,
			snapshot: { reservedCredits: 4, availableCredits: 6 },
		});
		// 4 + 4 fits the 10-credit pool; a third reservation does not.
		expect(
			await reserve(db, { id: "reservation-2", idempotencyKey: "seo-2" }),
		).toMatchObject({ allowed: true });
		expect(
			await reserve(db, { id: "reservation-3", idempotencyKey: "seo-3" }),
		).toMatchObject({ allowed: false, code: "monthly_credit_limit_reached" });
	});

	it("settles successful usage once, only for its own organization, into one pool draw", async () => {
		const { db, engine } = await setup();
		await reserve(db);

		await expect(settle(db, { organizationId: "other" })).rejects.toThrow(
			"not found",
		);
		expect(await settle(db)).toMatchObject({ status: "settled" });
		await settle(db, { id: "usage-replay" });

		expect(
			(
				await engine.query(
					"SELECT kind, credits::int FROM billing_credit_consumptions",
				)
			).rows,
		).toEqual([{ kind: "service", credits: 4 }]);
		expect(
			(
				await engine.query(
					"SELECT customer_metering_ready AS ready FROM billing_provider_usage",
				)
			).rows[0],
		).toEqual({ ready: true });
		expect(
			(await getCreditPoolSnapshot(db, { organizationId: "org-1", now: NOW }))
				?.breakdown,
		).toEqual({ ai: 0, toolRuns: 0, services: 4 });
	});

	it("releases credits on provider failure and refuses to reuse its receipt for another reservation", async () => {
		const { db, engine } = await setup();
		await reserve(db);
		const failed = {
			providerUsageId: "dataforseo:task-failed",
			providerCostMicros: 12_000,
		};

		expect(
			await settle(db, {
				...failed,
				id: "usage-failed",
				providerSucceeded: false,
			}),
		).toMatchObject({ status: "released", rejectionCode: "provider_failed" });
		expect(
			(
				await engine.query(
					"SELECT customer_metering_ready AS ready FROM billing_provider_usage",
				)
			).rows[0],
		).toEqual({ ready: false });

		await reserve(db, { id: "reservation-2", idempotencyKey: "seo-2" });
		await expect(
			settle(db, {
				...failed,
				id: "usage-collision",
				reservationId: "reservation-2",
			}),
		).rejects.toThrow("Failed to settle managed service credits");
		expect(
			(
				await engine.query(
					"SELECT status FROM billing_service_credit_reservations WHERE id = 'reservation-2'",
				)
			).rows[0],
		).toEqual({ status: "reserved" });
		expect(
			(
				await engine.query(
					"SELECT COUNT(*)::int AS count FROM billing_credit_consumptions",
				)
			).rows[0],
		).toEqual({ count: 0 });
	});

	it("refuses new reservations past service limits or when the service is disabled", async () => {
		const { db } = await setup();
		await reserve(db, { tediId: null });
		await settle(db, { tediId: null, providerCostMicros: 20_000 });

		// The settled 4 credits and 20,000 micros count toward both limits:
		// a new reservation alone (4 credits, 30,000 micros) would fit.
		for (const [controls, code] of [
			[{ monthlyCreditLimit: 7 }, "service_monthly_credit_limit"],
			[{ monthlyProviderCostLimitMicros: 40_000 }, "provider_cost_limit"],
			[{ enabled: false }, "service_disabled"],
		] as const) {
			await setBillingServiceCreditControls(db, {
				organizationId: "org-1",
				serviceKey: "seo",
				enabled: true,
				updatedBy: "owner-1",
				now: NOW,
				...controls,
			});
			expect(
				await reserve(db, { id: code, idempotencyKey: code, tediId: null }),
			).toMatchObject({ allowed: false, code });
		}
	});
});
