import { billingPlanVersions } from "../schema-pg/tables/billing";
import { DatabaseSync } from "node:sqlite";
import {
	afterEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { renderLogsDbSchema } from "../../scripts/logs-db-schema";
import { configureLogStore } from "../log-stores";
import { postgresClientView } from "../core-store/client";
import type { NewProviderExecutionAttemptRow } from "../schema/provider-executions";
import { createD1Facade } from "../test/d1-facade";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import { recordLegacyCodeRunCharge } from "../test/legacy-code-run-charge";
import {
	listCreditNotices,
	listCreditSubjectUsage,
	setCreditCaps,
} from "./billing/credit-limits";
import { resetCreditSubjectUsage } from "./billing/credit-usage-resets";
import {
	grantMemberCreditTopUp,
	listMemberCreditTopUps,
} from "./billing/member-credit-top-ups";
import { resetOrganizationCreditUsage } from "./billing/organization-credit-usage-resets";
import {
	insertUsageResetGrant,
	listUsageResetGrants,
} from "./billing/usage-reset-grants";
import { getCreditPoolSnapshot } from "./billing/credit-pool";
import {
	grantTopUpCredits,
	setAccountCredits,
	setPayAsYouGo,
} from "./billing/credit-top-ups";
import { listActiveTopUpPacks } from "./billing/top-up-packs";
import { listDailyCreditUsage } from "./billing/dashboard";
import { recordBillingProviderReconciliation } from "./billing/provider-reconciliation";
import {
	claimStripeMeterOutbox,
	markStripeMeterOutboxFailed,
	STRIPE_METER_OUTBOX_MAX_ATTEMPTS,
} from "./billing/meter-outbox";
import {
	activateProviderCustomerBilling,
	linkBillingAccountStripeCustomerIfUnbound,
} from "./billing/billing-accounts";
import {
	getBillingEntitlement,
	getBillingEntitlementByStripeCustomerId,
} from "./billing/entitlements";
import {
	estimateAiCredits,
	outputTokensWithin,
	prepareAiCreditEstimate,
	UNPRICED_WORKERS_AI_HOLD_CREDITS,
} from "./billing/ai-credit-estimates";
import {
	expireBillingReservations,
	reserveBillingUsage,
} from "./billing/reservations";
import {
	recordWalletUsageCharge,
	settleBillingUsage,
} from "./billing/settlement";
import { postWalletFlush } from "./billing/wallet-flush";
import {
	markStripeWebhookEventFailed,
	markStripeWebhookEventProcessed,
} from "./billing/stripe-webhook-lease";
import {
	applyStripeBillingWebhook,
	claimStripeWebhookEvent,
	hasNewerProcessedStripeWebhookEvent,
} from "./billing/stripe-webhooks";
import {
	activeAgentsAmountMicros,
	getPlanAgentPricing,
	listActiveBillingAgents,
} from "./billing/active-agents";

const PERIOD_START = "2026-07-01T00:00:00.000Z";
const PERIOD_END = "2026-08-01T00:00:00.000Z";
/** 1 EUR = 1 USD keeps the arithmetic readable: 1 credit = 5,000 USD micros of provider cost. */
const PARITY_FX = {
	microUsdPerEur: 1_000_000,
	source: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
	asOf: "2026-07-01",
};
const ORG_PERIOD = {
	organizationId: "org-1",
	periodStart: PERIOD_START,
	periodEnd: PERIOD_END,
};
const NOW = "2026-07-27T12:00:00.000Z";
const DEPLOYMENT_SCOPE = '["azure-openai","test"]';

const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const database of databases.splice(0)) database.close();
});

function openDatabase() {
	const database = new DatabaseSync(":memory:");
	databases.push(database);
	return database;
}

async function setup(observe?: (query: string, params: unknown[]) => void) {
	const { db, pg, engine, close } = await createMigratedPostgres(observe);
	onTestFinished(close);
	await pg.insert(billingPlanVersions).values({
		id: "growth-v1",
		planKey: "growth",
		version: 1,
		status: "active",
		name: "Growth",
		currency: "eur",
		monthlyPriceMicros: 200_000_000,
		annualPriceMicros: 2_000_000_000,
		maxTedis: 1,
		maxCronJobsPerTedi: 10,
		maxIterationsPerTask: 16,
		allowOverage: true,
		includedMonthlyCredits: 100,
		creditFx: PARITY_FX,
		effectiveAt: "2026-01-01T00:00:00.000Z",
		createdAt: NOW,
	});
	await engine.exec(`
		INSERT INTO organizations (id, name, slug, features)
			VALUES ('org-1', 'Org 1', 'org-1', '{"os":false}');
		INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('tedi-1', 'org-1', 'tedi-1', 'tedi-1');
		INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode,
			stripe_environment, stripe_customer_id, overage_enabled,
			period_start, period_end, created_at, updated_at
		) VALUES ('org-1','growth-v1','active','stripe','live','cus_1',false,
			'${PERIOD_START}','${PERIOD_END}','${NOW}','${NOW}');
	`);
	// Each input or output token in the standard fixture costs 1 USD micro.
	await publishRate(
		engine,
		"azure-openai",
		"gpt-5.6-terra",
		DEPLOYMENT_SCOPE,
		1_000_000,
	);
	return {
		db,
		engine,
		now: NOW,
	};
}

async function publishRate(
	engine: PostgresTestEngine,
	provider: string,
	model: string,
	scope: string,
	microsPerMillion: number,
	effectiveFrom = "2026-01-01T00:00:00.000Z",
) {
	await engine.query(
		`INSERT INTO provider_model_rate_versions (
		id, provider, model_id, deployment_scope, effective_from,
		input_microusd_per_million, output_microusd_per_million,
		cache_read_microusd_per_million, cache_write_microusd_per_million,
		currency, evidence_uri, evidence_digest, verified_at, published_at, published_by, change_reason
	) VALUES ($1, $2, $3, $4, $5, $6, $6, $6, $6,
		'USD', 'https://example.test/rates', 'digest', '2026-01-01T00:00:00.000Z',
		'2026-01-01T00:00:00.000Z', 'test', 'fixture')`,
		[
			`${provider}:${model}`,
			provider,
			model,
			scope,
			effectiveFrom,
			microsPerMillion,
		],
	);
}

type BillingDb = Awaited<ReturnType<typeof setup>>["db"];
type ReservationInput = Parameters<typeof reserveBillingUsage>[1];

async function insertReservation(
	engine: PostgresTestEngine,
	id: string,
	credits = 0,
	status = "reserved",
) {
	await engine.query(
		`INSERT INTO billing_usage_reservations (
		id, organization_id, plan_version_id, status, source, provider, model,
		estimated_input_tokens, estimated_output_tokens, estimated_charge_micros,
		credits, period_start, period_end, idempotency_key, expires_at, created_at, updated_at
	) VALUES ($1, 'org-1', 'growth-v1', $2, 'operator', 'azure-openai', 'gpt-5.6-terra',
		0, 0, 0, $3, '${PERIOD_START}', '${PERIOD_END}', 'test:' || $1,
		'2026-07-27T12:10:00.000Z', '${NOW}', '${NOW}')`,
		[id, status, credits],
	);
}

function reserve(
	db: BillingDb,
	id: string,
	overrides: Partial<ReservationInput> = {},
) {
	const now = overrides.now ?? NOW;
	return reserveBillingUsage(db, {
		id,
		organizationId: "org-1",
		source: "operator",
		provider: "azure-openai",
		model: "gpt-5.6-terra",
		deploymentScope: DEPLOYMENT_SCOPE,
		estimatedInputTokens: 10_000,
		estimatedOutputTokens: 0,
		idempotencyKey: `reserve:${id}`,
		expiresAt: new Date(Date.parse(now) + 600_000).toISOString(),
		now,
		...overrides,
	});
}

function usageCharge(id: string, now: string, providerCostMicros: number) {
	return {
		id,
		organizationId: "org-1",
		gatewayLogId: `gateway:${id}`,
		provider: "azure-openai",
		model: "gpt-5.6-terra",
		source: "operator" as const,
		inputTokens: providerCostMicros,
		outputTokens: 0,
		providerCostMicros,
		usageQuality: "gateway_reported" as const,
		providerCostQuality: "estimated" as const,
		meteringReady: true,
		occurredAt: now,
		now,
	};
}

function settle(db: BillingDb, reservationId: string, cost: number, now = NOW) {
	return settleBillingUsage(db, {
		...usageCharge(`charge:${reservationId}`, now, cost),
		reservationId,
	});
}

function creditPool(db: BillingDb, now: string) {
	return getCreditPoolSnapshot(db, { organizationId: "org-1", now });
}

/** Records a settled AI call of `cost` USD micros against a fresh hold. */
async function spend(
	db: BillingDb,
	engine: PostgresTestEngine,
	id: string,
	cost: number,
	at = NOW,
) {
	await insertReservation(engine, id);
	return settle(db, id, cost, at);
}

async function addSecondOrganization(
	engine: PostgresTestEngine,
	withAccount = false,
) {
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-2','Org 2','org-2')",
	);
	if (withAccount)
		await engine.exec(`INSERT INTO billing_accounts (organization_id, plan_version_id, status, period_start, period_end, created_at, updated_at)
			VALUES ('org-2','growth-v1','active','${PERIOD_START}','${PERIOD_END}','${NOW}','${NOW}')`);
}

async function fundTopUpsAndPayg(
	db: BillingDb,
	packs: ReadonlyArray<
		readonly [id: string, credits: number, expiresAt: string]
	>,
) {
	for (const [id, credits, expiresAt] of packs) {
		await grantTopUpCredits(db, {
			id,
			organizationId: "org-1",
			credits,
			expiresAt,
			now: NOW,
			sourceType: "operator_grant",
			idempotencyKey: id,
		});
	}
	await setPayAsYouGo(db, {
		organizationId: "org-1",
		enabled: true,
		monthlyCapMicros: 1_000_000,
		actor: { id: "admin-1", type: "user" },
		now: NOW,
	});
}

it("groups daily credits within the selected tenant and window", async () => {
	const { db, engine } = await setup();
	await addSecondOrganization(engine);
	await engine.exec(`
		WITH usage(id, org, kind, credits, at) AS (VALUES
			('1','org-1','ai',2,'2026-07-27T00:00:00.000Z'),
			('2','org-1','ai',3,'2026-07-27T23:59:59.999Z'),
			('3','org-1','service',1,'2026-07-27T14:00:00.000Z'),
			('4','org-1','code_run',1,'2026-07-28T08:00:00.000Z'),
			('5','org-1','ai',7,'2026-07-26T23:59:59.999Z'),
			('6','org-1','ai',7,'2026-07-29T00:00:00.000Z'),
			('7','org-2','ai',7,'2026-07-27T12:00:00.000Z'))
		INSERT INTO billing_credit_consumptions (
			id, organization_id, kind, source_ref, period_start, period_end,
			credits, included_credits, top_up_credits, payg_credits, payg_charge_micros, created_at
		) SELECT id, org, kind, id, '${PERIOD_START}', '${PERIOD_END}', credits, credits, 0, 0, 0, at FROM usage;
	`);
	const totals = await listDailyCreditUsage(db, {
		organizationId: "org-1",
		from: "2026-07-27T00:00:00.000Z",
		to: "2026-07-29T00:00:00.000Z",
	});
	expect(totals).toEqual([
		{ day: "2026-07-27", kind: "ai", credits: 5 },
		{ day: "2026-07-27", kind: "service", credits: 1 },
		{ day: "2026-07-28", kind: "code_run", credits: 1 },
	]);
});

describe("organization credit pool", () => {
	it("draws wallet credits at the flush, not at the receipt", async () => {
		const { db, now } = await setup();
		await recordWalletUsageCharge(db, {
			...usageCharge("charge-1", now, 15_000),
			...ORG_PERIOD,
			holdId: "hold-1",
			credits: 3,
		});
		expect(await creditPool(db, now)).toMatchObject({ usedCredits: 0 });
		await postWalletFlush(db, {
			organizationId: "org-1",
			flushId: "flush-1",
			now,
			groups: [
				{
					...ORG_PERIOD,
					key: "member-1",
					kind: "ai" as const,
					tediId: null,
					userId: "user-1",
					credits: 3,
					anonymousLoads: 3,
					namedLoads: 0,
					runs: 3,
					firstAt: now,
				},
			],
		});
		expect(await creditPool(db, now)).toMatchObject({ usedCredits: 3 });
	});

	it("enforces holds and charges the rounded settlement only once", async () => {
		const { db, now } = await setup();
		expect(await reserve(db, "r1")).toMatchObject({
			allowed: true,
			reservation: { credits: 2 },
		});
		expect((await creditPool(db, now))?.heldCredits).toBe(2);
		const over = await reserve(db, "over", { estimatedInputTokens: 500_000 });
		expect(over).toMatchObject({
			allowed: false,
			code: "monthly_credit_limit_reached",
		});

		// 25,001 USD micros at parity: ceil(EUR 0.025001 × 2 / EUR 0.01).
		await settle(db, "r1", 25_001);
		expect(await creditPool(db, now)).toMatchObject({
			usedCredits: 6,
			heldCredits: 0,
		});
		await settle(db, "r1", 25_001);
		expect((await creditPool(db, now))?.usedCredits).toBe(6);
	});

	it("spends included credits first, then the soonest-expiring top-up, then pay-as-you-go", async () => {
		const { db, engine, now } = await setup();
		await fundTopUpsAndPayg(db, [
			["late", 30, "2027-07-01T00:00:00.000Z"],
			["early", 20, "2027-01-01T00:00:00.000Z"],
		]);
		expect((await creditPool(db, now))?.availableCredits).toBe(100 + 50 + 100);
		await spend(db, engine, "first", 700_000);
		const topUps =
			"SELECT id, consumed_credits::int AS used FROM billing_credit_top_ups ORDER BY id";
		expect((await engine.query(topUps)).rows).toEqual([
			{ id: "early", used: 20 },
			{ id: "late", used: 20 },
		]);

		await spend(db, engine, "second", 100_000);
		expect(await creditPool(db, now)).toMatchObject({
			includedUsedCredits: 100,
			topUpUsedCredits: 50,
			topUpCredits: 0,
			payAsYouGo: { spentMicros: 100_000, usedCredits: 10 },
			availableCredits: 90,
		});
		const metered = "SELECT quantity::int FROM billing_credit_meter_outbox";
		expect((await engine.query(metered)).rows).toEqual([{ quantity: 10 }]);
	});

	it("caps the metered quantity when final usage exceeds the hold", async () => {
		const { db, engine, now } = await setup();
		await fundTopUpsAndPayg(db, []);
		await spend(db, engine, "first", 950_000);
		await insertReservation(engine, "last", 1);
		await settle(db, "last", 100_000);
		const metered = await engine.query(
			"SELECT sum(quantity)::int AS quantity FROM billing_credit_meter_outbox",
		);
		expect(metered.rows).toEqual([{ quantity: 100 }]);
		expect((await creditPool(db, now))?.payAsYouGo.spentMicros).toBe(1_000_000);
	});

	it("caps the metered wallet flush and direct pool settlements together, including retries", async () => {
		const { db, engine, now } = await setup();
		await fundTopUpsAndPayg(db, []);
		await spend(db, engine, "pool", 900_000);
		// Each side saw room for its own hold before either one posted.
		await insertReservation(engine, "direct", 20);
		const flush = () =>
			postWalletFlush(db, {
				organizationId: "org-1",
				flushId: "wallet",
				now,
				groups: [
					{
						...ORG_PERIOD,
						key: "group",
						kind: "ai",
						tediId: null,
						userId: null,
						credits: 20,
						anonymousLoads: 0,
						namedLoads: 0,
						runs: 1,
						firstAt: now,
					},
				],
			});
		await Promise.all([flush(), settle(db, "direct", 100_000)]);
		await flush();
		await spend(db, engine, "past-cap", 50_000);
		expect(
			(
				await engine.query(
					"SELECT sum(quantity)::int AS quantity FROM billing_credit_meter_outbox",
				)
			).rows,
		).toEqual([{ quantity: 100 }]);
		expect(await creditPool(db, now)).toMatchObject({
			usedCredits: 230,
			payAsYouGo: { spentMicros: 1_000_000 },
		});
	});

	it("resets an organization's included usage without refunding purchased credits", async () => {
		const { db, engine, now } = await setup();
		await fundTopUpsAndPayg(db, [["pack", 50, "2027-07-01T00:00:00.000Z"]]);
		await spend(db, engine, "first", 800_000);
		await recordLegacyCodeRunCharge(db, {
			organizationId: "org-1",
			executionId: "tedi-run",
			tediId: "tedi-1",
			credits: 2,
			now,
		});
		const before = await creditPool(db, now);
		const reset = {
			id: "org-reset",
			organizationId: "org-1",
			periodStart: PERIOD_START,
			reason: "Limit reached during launch",
			actor: { id: "platform-admin-1", type: "user" },
			now,
		};
		expect(
			await resetOrganizationCreditUsage(db, {
				...reset,
				periodStart: "2000-01-01T00:00:00.000Z",
			}),
		).toBeNull();
		const cleared = await resetOrganizationCreditUsage(db, reset);
		expect(cleared).toMatchObject({
			includedCredits: 100,
			kept: {
				topUpCredits: 50,
				paygChargeMicros: before!.payAsYouGo.spentMicros,
			},
			subjects: [{ subjectKind: "tedi", subjectKey: "tedi-1", usedCredits: 2 }],
		});
		const after = await creditPool(db, now);
		// Plan credits come back; the used pack and pay-as-you-go spend stay used.
		expect(after).toMatchObject({
			includedUsedCredits: 0,
			remainingIncludedCredits: 100,
			usedCredits: before!.usedCredits - 100,
			topUpUsedCredits: 50,
			topUpCredits: 0,
			payAsYouGo: { spentMicros: before!.payAsYouGo.spentMicros },
			availableCredits: before!.availableCredits + 100,
		});
		expect(
			(
				await engine.query(
					"SELECT subject_kind FROM billing_credit_usage_totals ORDER BY subject_kind",
				)
			).rows,
		).toEqual([{ subject_kind: "organization" }]);
		expect(await listCreditNotices(db, ORG_PERIOD)).toEqual([]);
		const audit =
			"SELECT action, resource_id, actor_id FROM audit_events WHERE action = 'billing.credit_usage_reset'";
		expect((await engine.query(audit)).rows).toEqual([
			{
				action: "billing.credit_usage_reset",
				resource_id: "org-1",
				actor_id: "platform-admin-1",
			},
		]);
	});

	it("uses the oldest unexpired usage reset grant in the reset batch", async () => {
		const { db, engine, now } = await setup();
		await spend(db, engine, "first", 800_000);
		const grant = (id: string, grantedAt: string, expiresAt: string) =>
			insertUsageResetGrant(db, {
				id,
				organizationId: "org-1",
				grantedBy: "platform-admin-1",
				grantedAt,
				expiresAt,
				reason: null,
			});
		await grant(
			"expired",
			"2026-07-01T00:00:00.000Z",
			"2026-07-20T00:00:00.000Z",
		);
		await grant(
			"newer",
			"2026-07-26T00:00:00.000Z",
			"2026-08-30T00:00:00.000Z",
		);
		await grant(
			"older",
			"2026-07-25T00:00:00.000Z",
			"2026-08-30T00:00:00.000Z",
		);
		// A retried grant with the same id adds no second reset.
		await grant(
			"older",
			"2026-07-25T00:00:01.000Z",
			"2026-08-30T00:00:00.000Z",
		);
		const use = (id: string) =>
			resetOrganizationCreditUsage(db, {
				id,
				organizationId: "org-1",
				periodStart: PERIOD_START,
				actor: { id: "owner-1", type: "user" },
				now,
				useGrant: true,
			});
		expect(await use("first-use")).toMatchObject({ includedCredits: 100 });
		expect(await use("second-use")).not.toBeNull();
		// Only the expired grant is left, and it cannot be used.
		expect(await use("third-use")).toBeNull();
		const rows = await listUsageResetGrants(db, {
			organizationId: "org-1",
			since: "2026-06-27T00:00:00.000Z",
		});
		expect(
			Object.fromEntries(rows.map((row) => [row.id, row.resetId])),
		).toEqual({ older: "first-use", newer: "second-use", expired: null });
	});

	it("records each organization credit notice at the first threshold crossing", async () => {
		const { db, engine, now } = await setup();
		const nextDay = "2026-07-28T00:00:00.000Z";
		for (const [id, cost, at] of [
			["at-80", 400_000, now],
			["at-100", 100_000, now],
			["over", 5_000, nextDay],
		] as const) {
			await spend(db, engine, id, cost, at);
		}
		expect(await listCreditNotices(db, ORG_PERIOD)).toEqual([
			{ threshold: 80, reachedAt: now },
			{ threshold: 100, reachedAt: now },
		]);
	});

	it.each([80, 100])(
		"raises one notice on a plan without included credits when spending first reaches %i%% of the pay-as-you-go limit",
		async (first) => {
			const { db, engine, now } = await setup();
			await engine.exec(
				"UPDATE billing_accounts SET included_credits_override = 0",
			);
			const limit = (enabled: boolean, monthlyCapMicros: number | null) =>
				setPayAsYouGo(db, {
					organizationId: "org-1",
					enabled,
					monthlyCapMicros,
					actor: { id: "admin-1", type: "user" },
					now,
				});
			const thresholds = async () =>
				(await listCreditNotices(db, ORG_PERIOD)).map((row) => row.threshold);
			const stored = async () =>
				(await engine.query("SELECT threshold FROM billing_credit_notices"))
					.rows;

			// Off: nothing to be a percentage of, so no notice and no email.
			await spend(db, engine, "off", 15_000);
			expect(await stored()).toEqual([]);

			await limit(true, 1_000_000);
			const spent = (await creditPool(db, now))!.payAsYouGo.spentMicros;
			// USD 5,000 micros are 1 credit, EUR 0.01.
			const upTo = (micros: number) => (micros - spent) / 2;
			await spend(db, engine, "at-79", upTo(790_000));
			expect(await stored()).toEqual([]);
			if (first === 80) {
				await spend(db, engine, "at-80", 5_000);
				expect(await thresholds()).toEqual([80]);
			}
			await spend(db, engine, "at-100", first === 80 ? 100_000 : 105_000);
			expect(await thresholds()).toEqual([first]);
			expect(await stored()).toHaveLength(1);

			// A higher limit clears the warning; so does switching it off.
			await limit(true, 10_000_000);
			expect(await thresholds()).toEqual([]);
			await limit(false, null);
			expect(await thresholds()).toEqual([]);
		},
	);

	it("audits a tedi cap reset without refunding organization credits", async () => {
		const { db, engine, now } = await setup();
		await setCreditCaps(db, {
			organizationId: "org-1",
			caps: [
				{ subjectKind: "tedi", subjectKey: "tedi-1", monthlyCapCredits: 2 },
			],
			updatedBy: "admin",
			now,
		});
		const run = (executionId: string) =>
			recordLegacyCodeRunCharge(db, {
				organizationId: "org-1",
				executionId,
				tediId: "tedi-1",
				credits: 2,
				now,
			});
		await run("before-reset");
		expect((await run("after-reset")).allowed).toBe(false);
		const reset = {
			id: "reset-1",
			organizationId: "org-1",
			periodStart: PERIOD_START,
			subjectKind: "tedi" as const,
			subjectKey: "tedi-1",
			actor: { id: "owner-1", type: "user" as const },
			now,
		};
		expect(
			await resetCreditSubjectUsage(db, {
				...reset,
				periodStart: "2000-01-01T00:00:00.000Z",
			}),
		).toBeNull();
		expect((await run("after-reset")).allowed).toBe(false);
		expect(await resetCreditSubjectUsage(db, reset)).toEqual({
			previousUsedCredits: 2,
		});
		expect(await creditPool(db, now)).toMatchObject({
			usedCredits: 2,
			remainingIncludedCredits: 98,
		});
		expect((await run("after-reset")).allowed).toBe(true);
		const audit = "SELECT action, resource_id, actor_id FROM audit_events";
		expect((await engine.query(audit)).rows).toEqual([
			{
				action: "billing.credit_usage_reset",
				resource_id: "tedi-1",
				actor_id: "owner-1",
			},
		]);
	});

	it("enforces tedi and member AI holds", async () => {
		const { db, now } = await setup();
		await setCreditCaps(db, {
			organizationId: "org-1",
			caps: [
				{ subjectKind: "member", subjectKey: "user-1", monthlyCapCredits: 3 },
				{ subjectKind: "tedi", subjectKey: "tedi-1", monthlyCapCredits: 5 },
			],
			updatedBy: "admin",
			now,
		});
		const hold = (id: string, userId?: string) =>
			reserve(db, id, { tediId: "tedi-1", userId });
		expect((await hold("member", "user-1")).allowed).toBe(true);
		expect(await hold("over-member", "user-1")).toMatchObject({
			allowed: false,
			code: "member_monthly_credit_cap_reached",
		});
		expect((await hold("scheduled")).allowed).toBe(true);
		expect(await hold("over-tedi", "user-2")).toMatchObject({
			allowed: false,
			code: "tedi_monthly_credit_cap_reached",
		});
		expect(
			(await reserve(db, "another-member", { userId: "user-2" })).allowed,
		).toBe(true);
		await settle(db, "member", 10_000);
		await settle(db, "scheduled", 10_000);
		const usage = await listCreditSubjectUsage(db, {
			...ORG_PERIOD,
			subjectKind: "member",
		});
		expect(usage).toMatchObject([
			{ subjectKey: "user-1", usedCredits: 2, monthlyCapCredits: 3 },
		]);
	});

	it("lets an operator override included credits with an audited entitlement bump", async () => {
		const { db, engine, now } = await setup();
		await setAccountCredits(db, {
			organizationId: "org-1",
			includedCreditsOverride: 1_000_000,
			reason: "contract",
			actor: { id: "operator-1", type: "user" },
			now,
		});
		expect(
			(await getBillingEntitlement(db, "org-1"))?.account.entitlementVersion,
		).toBe(2);
		expect((await creditPool(db, now))?.includedCredits).toBe(1_000_000);
		const audit = "SELECT action, resource_id FROM audit_events";
		expect((await engine.query(audit)).rows).toEqual([
			{ action: "billing.included_credits_set", resource_id: "org-1" },
		]);
	});

	it("records who turned pay-as-you-go on or off", async () => {
		const { db, engine, now } = await setup();
		const toggle = { organizationId: "org-1", now };
		await setPayAsYouGo(db, {
			...toggle,
			enabled: true,
			monthlyCapMicros: 1_000_000,
			actor: { id: "admin-1", type: "user" },
		});
		await setPayAsYouGo(db, {
			...toggle,
			enabled: false,
			monthlyCapMicros: null,
			actor: { id: "admin-2", type: "user" },
		});
		const audit =
			"SELECT actor_id, action, (metadata->>'enabled')::boolean AS enabled FROM audit_events ORDER BY actor_id";
		expect((await engine.query(audit)).rows).toEqual([
			{
				actor_id: "admin-1",
				action: "billing.pay_as_you_go_set",
				enabled: true,
			},
			{
				actor_id: "admin-2",
				action: "billing.pay_as_you_go_set",
				enabled: false,
			},
		]);
	});

	it("sells only the newest active version of a top-up pack", async () => {
		const { db, engine, now } = await setup();
		await engine.exec(`INSERT INTO billing_top_up_pack_versions (
			id, pack_key, version, status, name, currency, price_micros, credits,
			valid_months, stripe_environment, stripe_lookup_key, effective_at, created_at
		) SELECT 'pack-' || v, 'credits-1000', v, 'active', 'Pack', 'eur', 1, 1000,
			12, 'live', 'price-' || v, '${now}', '${now}' FROM (SELECT 1 v UNION SELECT 2)`);
		const live = { stripeEnvironment: "live", now } as const;
		const packs = await listActiveTopUpPacks(db, live);
		expect(packs.map((pack) => pack.stripeLookupKey)).toEqual(["price-2"]);
	});

	it("reopens the default member cap with one audited credit grant", async () => {
		const { db, engine, now } = await setup();
		const organization = { organizationId: "org-1", now };
		const memberPeriod = { ...ORG_PERIOD, userId: "member-1" };
		await setCreditCaps(db, {
			...organization,
			caps: [],
			defaultMemberCapCredits: 10,
			updatedBy: "admin-1",
		});
		const run = (executionId: string, credits: number) =>
			recordLegacyCodeRunCharge(db, {
				...organization,
				executionId,
				userId: "member-1",
				credits,
			});
		const notices =
			"SELECT threshold::int FROM billing_member_credit_notices WHERE user_id = 'member-1' ORDER BY threshold";
		expect((await run("run-1", 8)).allowed).toBe(true);
		expect(await run("run-1", 8)).toMatchObject({
			allowed: true,
			replayed: true,
		});
		expect((await engine.query(notices)).rows).toEqual([{ threshold: 80 }]);
		expect((await run("run-2", 2)).allowed).toBe(true);
		expect((await engine.query(notices)).rows).toEqual([
			{ threshold: 80 },
			{ threshold: 100 },
		]);
		const refused = {
			allowed: false,
			code: "member_monthly_credit_cap_reached",
		};
		expect(await run("capped", 1)).toEqual(refused);

		const grant = {
			...memberPeriod,
			id: "grant-1",
			credits: 5,
			grantedBy: "admin-1",
			idempotencyKey: "grant-1",
			now,
		};
		await grantMemberCreditTopUp(db, grant);
		await grantMemberCreditTopUp(db, { ...grant, id: "grant-replay" });
		expect((await run("use-grant", 5)).allowed).toBe(true);
		expect(await run("over-grant", 1)).toEqual(refused);
		expect(await listMemberCreditTopUps(db, memberPeriod)).toMatchObject([
			{ id: "grant-1", credits: 5, grantedBy: "admin-1" },
		]);
		const audit =
			"SELECT actor_id, resource_id FROM audit_events WHERE action='billing.member_credit_top_up'";
		expect((await engine.query(audit)).rows).toEqual([
			{ actor_id: "admin-1", resource_id: "grant-1" },
		]);
	});

	describe("Workers AI calls without a governed rate", () => {
		const WORKERS_AI_SCOPE = '["workers-ai","account-1"]';
		function autoExecution(allowedModels: string[]) {
			return {
				provider: "workers-ai",
				requestModel: "cloudflare/auto",
				autoRouting: {
					version: 1,
					modality: "text",
					mode: "restricted",
					allowedProviders: ["workers-ai"],
					allowedModels,
				},
				gatewayAccountId: "account-1",
				gatewayId: "gateway-1",
				transportKind: "gateway-https",
				apiKind: "workers-ai-chat",
			} as unknown as NewProviderExecutionAttemptRow;
		}

		it("uses an unpriced hold until the Workers AI rate takes effect", async () => {
			const { db, engine, now } = await setup();
			const model = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
			const effectiveFrom = "2026-07-28T00:00:00.000Z";
			await publishRate(
				engine,
				"workers-ai",
				model,
				WORKERS_AI_SCOPE,
				10_000_000,
				effectiveFrom,
			);
			for (const [at, credits] of [
				[now, UNPRICED_WORKERS_AI_HOLD_CREDITS],
				[effectiveFrom, 20],
			] as const) {
				const hold = await reserve(db, at, {
					now: at,
					provider: "workers-ai",
					model,
					deploymentScope: WORKERS_AI_SCOPE,
				});
				expect(hold).toMatchObject({ allowed: true, reservation: { credits } });
			}
			const unknown = { model: "unknown-model" };
			expect(await reserve(db, "unpriced", unknown)).toMatchObject({
				allowed: false,
				code: "pricing_unavailable",
			});
		});

		// Auto Router admission happens before it picks a model, so the hold
		// covers the dearest model the admitted routing allows.
		it("prices the Auto Router at its most expensive allowed model", async () => {
			const { db, engine, now } = await setup();
			const kimi = "@cf/moonshotai/kimi-k2.7-code";
			const llama = "@cf/meta/llama-3.1-8b-instruct-fast";
			await publishRate(
				engine,
				"workers-ai",
				kimi,
				WORKERS_AI_SCOPE,
				4_000_000,
			);
			await publishRate(engine, "workers-ai", llama, WORKERS_AI_SCOPE, 500_000);
			const estimate = (allowedModels?: string[]) =>
				estimateAiCredits(db, {
					creditFx: PARITY_FX,
					provider: "workers-ai",
					model: "cloudflare/auto",
					execution: allowedModels && autoExecution(allowedModels),
					estimatedInputTokens: 10_000,
					estimatedOutputTokens: 0,
					now,
				});
			// Kimi costs 8 credits and Llama costs 1.
			expect(await estimate([llama, kimi])).toBe(8);
			expect(await estimate([llama, "@cf/cloudflare/clef-flash"])).toBe(
				UNPRICED_WORKERS_AI_HOLD_CREDITS,
			);
			expect(await estimate()).toBe(UNPRICED_WORKERS_AI_HOLD_CREDITS);

			// Fewer credits buy fewer output tokens, at the dearest model's price.
			const quote = (
				await prepareAiCreditEstimate(db, {
					provider: "workers-ai",
					model: "cloudflare/auto",
					execution: autoExecution([llama, kimi]),
					estimatedInputTokens: 10_000,
					estimatedOutputTokens: 16_000,
					now,
				})
			)(PARITY_FX)!;
			expect(quote.credits).toBe(21);
			const within = outputTokensWithin(quote, 18, 16_000)!;
			expect(within).toBe(12_500);
			expect(quote.creditsFor(within)).toBe(18);
			expect(quote.creditsFor(within + 1)).toBe(19);
			expect(outputTokensWithin(quote, 1, 16_000)).toBeNull();
		});
	});
});

describe("billing admission and settlement", () => {
	it("scopes Stripe customers by environment and refuses rebinding", async () => {
		const { db, now } = await setup();
		const byCustomer = (environment: "live" | "test") =>
			getBillingEntitlementByStripeCustomerId(db, "cus_1", environment);
		expect((await byCustomer("live"))?.account.organizationId).toBe("org-1");
		expect(await byCustomer("test")).toBeNull();
		const link = (stripeCustomerId: string) =>
			linkBillingAccountStripeCustomerIfUnbound(db, {
				organizationId: "org-1",
				stripeCustomerId,
				stripeEnvironment: "live",
				now,
			});
		expect(await link("cus_1")).toBe(true);
		expect(await link("cus_other")).toBe(false);
	});

	it("records provider-authoritative variance without relabeling estimated rows", async () => {
		const { db, engine, now } = await setup();
		await insertReservation(engine, "reservation-reconcile");
		await settleBillingUsage(db, {
			...usageCharge("charge-reconcile", now, 2_000),
			reservationId: "reservation-reconcile",
			metadata: { providerResource: "tedix-resource" },
		});
		const reconciliation = await recordBillingProviderReconciliation(db, {
			id: "reconciliation-1",
			provider: "azure-openai",
			providerResource: "tedix-resource",
			periodStart: "2026-07-27T00:00:00.000Z",
			periodEnd: "2026-07-28T00:00:00.000Z",
			providerCostMicros: 8_000,
			evidenceRef: "azure-export:test",
			reconciledBy: "operator-1",
			includeLedgerCredits: true,
			now,
		});
		expect(reconciliation).toMatchObject({
			status: "variance",
			ledgerCostMicros: 2_000,
			varianceMicros: 6_000,
			usageRowCount: 1,
			metadata: { ledgerCredits: 1 },
		});
		const charge = `SELECT provider_cost_quality AS quality,
			provider_reconciled_at AS "reconciledAt" FROM billing_usage_charges`;
		expect((await engine.query(charge)).rows[0]).toEqual({
			quality: "estimated",
			reconciledAt: now,
		});
	});

	it("rejects invalid token partitions before financial writes", async () => {
		const { db, engine, now } = await setup();
		await insertReservation(engine, "hold");
		const charge = { ...usageCharge("charge", now, 0), reservationId: "hold" };
		for (const [inputTokens, outputTokens] of [
			[-10, 20],
			[0.5, 0.5],
			[Number.MAX_SAFE_INTEGER, 1],
		] as const) {
			await expect(
				settleBillingUsage(db, { ...charge, inputTokens, outputTokens }),
			).rejects.toThrow("Settled usage requires non-negative safe integers");
		}
		expect(
			(await engine.query("SELECT status FROM billing_usage_reservations"))
				.rows[0],
		).toEqual({ status: "reserved" });
		for (const table of [
			"billing_usage_periods",
			"billing_usage_charges",
			"billing_credit_consumptions",
			"billing_credit_meter_outbox",
		]) {
			expect(
				(await engine.query(`SELECT 1 FROM ${table} LIMIT 1`)).rows[0],
			).toBeUndefined();
		}
	});

	it("refuses settlement without an admission reservation or with another organization's hold", async () => {
		const { db, engine, now } = await setup();
		await addSecondOrganization(engine, true);
		await insertReservation(engine, "org-1-hold", 2);
		const charge = usageCharge("charge", now, 10_000);

		await expect(settleBillingUsage(db, charge)).rejects.toThrow(
			"billingReservationId is required",
		);
		await expect(
			settleBillingUsage(db, {
				...charge,
				organizationId: "org-2",
				reservationId: "org-1-hold",
			}),
		).rejects.toThrow("Billing reservation not found");
		const charges = "SELECT id FROM billing_usage_charges";
		expect((await engine.query(charges)).rows).toEqual([]);
		expect(await creditPool(db, now)).toMatchObject({
			usedCredits: 0,
			heldCredits: 2,
		});
	});

	it("deduplicates Stripe receipts and fences stale, expired, and rolled-back billing writes", async () => {
		const { db, now, engine } = await setup();
		const { account, plan } = (await getBillingEntitlement(db, "org-1"))!;
		const leaseExpiresAt = "2099-01-01T00:00:00.000Z";
		const oldEvent = {
			eventId: "evt-old",
			eventType: "invoice.paid",
			entityKey: "invoice:in_1",
			eventCreatedAt: 100,
			now,
			leaseExpiresAt,
		};
		const old = await claimStripeWebhookEvent(db, oldEvent);
		expect(old.claimed).toBe(true);
		expect((await claimStripeWebhookEvent(db, oldEvent)).claimed).toBe(false);
		await markStripeWebhookEventFailed(db, {
			...old.event,
			error: "temporary failure",
			now,
		});
		const oldRetry = await claimStripeWebhookEvent(db, oldEvent);
		expect(oldRetry).toMatchObject({
			claimed: true,
			event: { attemptCount: 2 },
		});
		expect(
			await markStripeWebhookEventProcessed(db, {
				...old.event,
				outcome: "applied",
				now,
			}),
		).toBe(false);

		const newer = await claimStripeWebhookEvent(db, {
			...oldEvent,
			eventId: "evt-new",
			eventType: "customer.subscription.deleted",
			entityKey: "sub:sub_1",
			eventCreatedAt: 200,
		});
		const projection = {
			account,
			currentPlan: plan,
			applyPlanFeatures: true,
			planKey: "growth",
			status: "cancelled",
			stripeEnvironment: "live",
			stripeCustomerId: "cus_1",
			periodStart: PERIOD_START,
			periodEnd: PERIOD_END,
			now,
		} as const;
		expect(await applyStripeBillingWebhook(db, newer.event, projection)).toBe(
			"applied",
		);
		const sameSub = { ...oldEvent, entityKey: "sub:sub_1" };
		expect(await hasNewerProcessedStripeWebhookEvent(db, sameSub)).toBe(true);
		const features =
			"SELECT features, updated_at FROM organizations WHERE id='org-1'";
		const afterCancellation = (await engine.query(features)).rows[0];
		expect(afterCancellation?.updated_at).toBe(now);
		const activation = {
			...projection,
			status: "active",
			now: "2026-07-28T00:00:00.000Z",
		} as const;
		expect(
			await applyStripeBillingWebhook(db, oldRetry.event, activation),
		).toBe("skipped_stale");
		const expiredEvent = {
			...oldEvent,
			eventId: "evt-expired",
			eventCreatedAt: 300,
			leaseExpiresAt: "2000-01-01T00:00:00.000Z",
		};
		const expired = await claimStripeWebhookEvent(db, expiredEvent);
		const current = (await getBillingEntitlement(db, "org-1"))!.account;
		const update = { ...activation, account: current };
		await expect(
			applyStripeBillingWebhook(db, expired.event, update),
		).rejects.toThrow("Stripe webhook lease or billing account changed");
		const retry = await claimStripeWebhookEvent(db, {
			...expiredEvent,
			leaseExpiresAt,
		});
		await engine.exec(`CREATE FUNCTION reject_billing_projection() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'billing projection failed'; END;
			$$;
			CREATE TRIGGER reject_billing_projection BEFORE UPDATE ON billing_accounts
			FOR EACH ROW EXECUTE FUNCTION reject_billing_projection()`);
		await expect(
			applyStripeBillingWebhook(db, retry.event, update),
		).rejects.toThrow("billing projection failed");

		const receipt =
			"SELECT status, outcome FROM stripe_webhook_events WHERE event_id = $1";
		expect(
			(await engine.query(receipt, [retry.event.eventId])).rows[0],
		).toEqual({
			status: "processing",
			outcome: null,
		});
		expect((await getBillingEntitlement(db, "org-1"))?.account).toEqual(
			current,
		);
		expect(current).toMatchObject({
			status: "cancelled",
			entitlementVersion: 2,
			stripeWebhookEventCreatedAt: 200,
		});
		expect((await engine.query(features)).rows[0]).toEqual(afterCancellation);
	});
});

it.each([
	["failed", STRIPE_METER_OUTBOX_MAX_ATTEMPTS - 2, 1],
	["dead", STRIPE_METER_OUTBOX_MAX_ATTEMPTS - 1, 0],
] as const)(
	"isolates environments and handles a %s event",
	async (status, attempts, retryCount) => {
		const { db, engine, now } = await setup();
		await engine.exec(`
			INSERT INTO billing_credit_consumptions (
				id, organization_id, kind, source_ref, period_start, period_end,
				credits, included_credits, top_up_credits, payg_credits, payg_charge_micros, created_at
			) VALUES ('usage', 'org-1', 'code_run', 'run', '${PERIOD_START}', '${PERIOD_END}', 10, 0, 0, 10, 100000, '${now}');
			INSERT INTO billing_credit_meter_outbox (
				id, organization_id, consumption_id, stripe_customer_id, stripe_environment,
				event_name, quantity, idempotency_key, attempt_count, next_attempt_at, created_at, updated_at
			) VALUES ('meter', 'org-1', 'usage', 'cus_1', 'test', 'tedix_credits', 10, 'meter', ${attempts}, '${now}', '${now}', '${now}');
		`);
		const claim = {
			now,
			leaseExpiresAt: "2099-01-01T00:00:00.000Z",
			limit: 10,
			stripeEnvironment: "test" as const,
		};
		expect(
			await claimStripeMeterOutbox(db, {
				...claim,
				stripeEnvironment: "live",
			}),
		).toEqual([]);
		expect(await claimStripeMeterOutbox(db, claim)).toHaveLength(1);
		await markStripeMeterOutboxFailed(db, {
			id: "meter",
			error: "Stripe failure",
			nextAttemptAt: now,
			now,
		});
		const row =
			"SELECT status, attempt_count::int FROM billing_credit_meter_outbox";
		expect((await engine.query(row)).rows[0]).toEqual({
			status,
			attempt_count: attempts + 1,
		});
		expect(await claimStripeMeterOutbox(db, claim)).toHaveLength(retryCount);
	},
);

it("activates a trial for the same period and fences stale activation", async () => {
	const { db, engine, now } = await setup();
	await engine.exec(
		"UPDATE billing_accounts SET status='trial', billing_mode='trial', stripe_customer_id=NULL",
	);
	const input = {
		organizationId: "org-1",
		entitlementVersion: 1,
		planVersionId: "growth-v1",
		metadata: { providerCustomerKey: "key" },
		now,
	};
	await activateProviderCustomerBilling(db, input);
	const account = async () =>
		(await getBillingEntitlement(db, "org-1"))?.account;
	expect(await account()).toMatchObject({
		status: "active",
		billingMode: "internal",
		entitlementVersion: 2,
		periodStart: PERIOD_START,
		periodEnd: PERIOD_END,
	});
	await engine.exec("UPDATE billing_accounts SET status='suspended'");
	await activateProviderCustomerBilling(db, input);
	expect(await account()).toMatchObject({
		status: "suspended",
		entitlementVersion: 2,
	});
});

async function postgresQueryPlan(
	engine: PostgresTestEngine,
	query: { sql: string; params: unknown[] },
) {
	const { rows } = await engine.query<{ "QUERY PLAN": string }>(
		`EXPLAIN ${query.sql}`,
		query.params,
	);
	return rows.map((row) => row["QUERY PLAN"]).join("\n");
}

function sqliteQueryPlan(sqlite: DatabaseSync, query: string) {
	return sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
		.map((row) => String(row.detail))
		.join("\n");
}

describe("billing reservation query budgets", () => {
	it.each([
		"2026-07-01T00:00:00.000Z",
		"2026-08-01T00:00:00.123Z",
		"2026-08-01T02:00:00.123+02:00",
	])("preserves expiry and period totals at %s", async (at) => {
		const { db, engine } = await setup();
		const second = Math.floor(Date.parse(at) / 1000) * 1000;

		for (const [id, offset, start = PERIOD_START, end = PERIOD_END] of [
			["expired", -1],
			["same-second", 500],
			["live", 1000],
			["settled", 1000],
			["prior-period", 1000, "2026-06-01T00:00:00.000Z"],
			["next-period", 1000, PERIOD_START, "2026-09-01T00:00:00.000Z"],
		] as const) {
			await insertReservation(
				engine,
				id,
				25,
				id === "settled" ? "settled" : "reserved",
			);
			await engine.query(
				"UPDATE billing_usage_reservations SET expires_at=$1, period_start=$2, period_end=$3 WHERE id=$4",
				[new Date(second + offset).toISOString(), start, end, id],
			);
		}
		expect((await creditPool(db, at))?.heldCredits).toBe(25);
	});

	it("aggregates reservations once through the org/status/expiry index range", async () => {
		const queries: Array<{ sql: string; params: unknown[] }> = [];
		const { db, engine, now } = await setup((sql, params) =>
			queries.push({ sql, params }),
		);
		await engine.exec(`
			INSERT INTO organizations (id, name, slug)
				SELECT 'background-' || tenant, 'Background', 'background-' || tenant
				FROM generate_series(1, 25) tenant;
			INSERT INTO billing_usage_reservations
				(id, organization_id, plan_version_id, status, source, provider, model,
				period_start, period_end, idempotency_key, expires_at)
				SELECT 'plan-row-' || tenant || '-' || n, 'background-' || tenant, 'growth-v1',
					CASE WHEN n % 2 = 0 THEN 'settled' ELSE 'reserved' END,
					'operator', 'azure-openai', 'gpt-5.6-terra',
					'${PERIOD_START}', '${PERIOD_END}', 'plan-row-' || tenant || '-' || n,
					CASE WHEN n % 5 = 0 THEN '2026-07-28T00:00:00.000Z' ELSE '2026-07-26T00:00:00.000Z' END
				FROM generate_series(1, 25) tenant CROSS JOIN generate_series(1, 200) n;
			ANALYZE billing_usage_reservations;
		`);
		await insertReservation(engine, "plan-live", 1);
		await creditPool(db, now);
		const query = queries.find(({ sql }) =>
			sql.includes("billing_usage_reservations"),
		)!;
		await engine.exec("SET enable_seqscan = off");
		const plan = await postgresQueryPlan(engine, query);
		expect(plan).toMatch(/idx_billing_reservation_org_status/);
		expect(plan).toMatch(/Index Cond: .*organization_id.*status.*expires_at/);
		expect(plan).not.toMatch(
			/Seq Scan on (?:held_ai|billing_usage_reservations)\b/,
		);
	});

	it("expires at most 500 reservations per tick and converges without touching live or settled rows", async () => {
		const queries: Array<{ sql: string; params: unknown[] }> = [];
		const { db, engine, now } = await setup((sql, params) =>
			queries.push({ sql, params }),
		);
		for (let index = 0; index < 503; index++)
			await insertReservation(engine, `expired-${index}`);
		await engine.exec(
			`UPDATE billing_usage_reservations SET expires_at='${now}'`,
		);
		await insertReservation(engine, "live");
		await insertReservation(engine, "settled", 0, "settled");
		expect(await expireBillingReservations(db, now)).toBe(500);
		const query = queries.find(({ sql }) =>
			sql.includes("billing_usage_reservations"),
		)!;
		await engine.exec("SET enable_seqscan = off");
		const plan = await postgresQueryPlan(engine, query);
		expect(plan).toContain("idx_billing_reservation_status_expiry");
		expect(plan).toMatch(/Index Cond: .*status.*expires_at/);
		expect(plan).not.toContain("Seq Scan on billing_usage_reservations");
		expect(await expireBillingReservations(db, now)).toBe(3);
		expect(await expireBillingReservations(db, now)).toBe(0);
		const remaining =
			"SELECT id, status FROM billing_usage_reservations WHERE status!='expired' ORDER BY id";
		expect((await engine.query(remaining)).rows).toEqual([
			{ id: "live", status: "reserved" },
			{ id: "settled", status: "settled" },
		]);
	});
});

describe("active billing agents", () => {
	it("counts distinct agents with activity in the tenant and billing period", async () => {
		const queries: Array<{ sql: string; params: unknown[] }> = [];
		const { db, engine } = await setup((sql, params) =>
			queries.push({ sql, params }),
		);
		await addSecondOrganization(engine);
		await engine.exec(`
			INSERT INTO tedis (id, organization_id, name, slug, display_name) VALUES
				('tedi-2','org-1','research','research','Research'),
				('tedi-3','org-1','idle','idle','Idle Tedi'),
				('tedi-9','org-2','tedi-9','tedi-9',NULL);
			INSERT INTO external_agent_principals (
				id, organization_id, key, display_name, credential_binding_type,
				credential_binding_id, created_by_type, created_by_id, metadata, created_at, updated_at
			) VALUES ('ext-1','org-1','devin-local','Devin local','api_key','cred-1','user','u-1','{}','${PERIOD_START}','${PERIOD_START}'),
				('ext-2','org-1','codex-local','Codex local','api_key','cred-2','user','u-1','{}','${PERIOD_START}','${PERIOD_START}'),
				('ext-3','org-1','retired-agent','Retired agent','api_key','cred-3','user','u-1','{}','${PERIOD_START}','${PERIOD_START}');
			UPDATE external_agent_principals SET status = 'retired' WHERE id = 'ext-3';
			INSERT INTO kernel_runtime_runs (
				id, organization_id, conversation_id, delegated_tedi_id, target_tedi_id, metadata, created_at, updated_at
			) VALUES
				('run-t1','org-1','conv-1','tedi-1',NULL,'{}','2026-07-10T09:00:00.000Z','2026-07-10T09:00:00.000Z'),
				('run-t2','org-1','conv-2',NULL,'tedi-2','{"homeDelegation":{"workOrder":{"targetTediId":"tedi-2"}}}',
					'2026-07-20T09:00:00.000Z','2026-07-20T09:00:00.000Z'),
				('run-idle','org-1','conv-3','tedi-3',NULL,'{}','2026-06-15T09:00:00.000Z','2026-06-15T09:00:00.000Z'),
				('run-org2','org-2','conv-9','tedi-9',NULL,'{}','2026-07-10T09:00:00.000Z','2026-07-10T09:00:00.000Z');
			INSERT INTO tedi_call_costs (
				id, tedi_id, org_id, gateway_log_id, gateway_id, snapshot_at, model, session_type, source
			) VALUES ('cost-t1','tedi-1','org-1','log-1','gw','2026-07-11T10:00:00.000Z','gpt-5.6-terra','tedi','ai-gateway-log');
			INSERT INTO skill_entries (id, organization_id, title, content)
				VALUES ('skill-1','org-1','Research','Fixture');
			INSERT INTO external_agent_sessions (
				id, organization_id, principal_id, external_session_key, harness,
				harness_version, model_provider, model_id, model_version, identity_source,
				started_at, last_seen_at
			) VALUES ('sess-1','org-1','ext-1','session:1','codex','1','example','fixture','1','declared','${PERIOD_START}','${PERIOD_START}'),
				('sess-3','org-1','ext-3','session:3','codex','1','example','fixture','1','declared','${PERIOD_START}','${PERIOD_START}');
			INSERT INTO skill_runs (skill_revision, 
				id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, started_at
			) VALUES (1, 'skill-t2','org-1','skill-1','tedi-2','wf-1','production','completed','2026-07-12 09:00:00');
			INSERT INTO external_agent_attributions (
				id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at
			) VALUES
				('attr-1','org-1','ext-1','sess-1','mcp_execution','exec-1','executor','2026-07-15T12:00:00.000Z'),
				('attr-end','org-1','ext-1','sess-1','mcp_execution','exec-end','executor','${PERIOD_END}'),
				('attr-retired','org-1','ext-3','sess-3','work_item_attempt','attempt-3','executor','2026-07-19T12:00:00.000Z');
			INSERT INTO external_agent_attributions (
				id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at
			) SELECT 'core-' || n, 'org-1', 'ext-1', 'sess-1', 'mcp_execution', 'core-' || n,
				'executor', '${PERIOD_START}'
				FROM generate_series(1, 3000) n;
			ANALYZE external_agent_attributions;
		`);
		const logs = openDatabase();
		logs.exec(renderLogsDbSchema("external_agent_attributions"));
		// No directory table: billing searches the writer instead of reading its range.
		logs.exec(`
			WITH activity(id, org, principal, at) AS (VALUES
				('attr-1','org-1','ext-1','2026-07-15T12:00:00.000Z'),
				('historical','org-1','ext-outside','2026-06-30T23:59:59.999Z'),
				('removed-principal','org-1','ext-old','2026-07-05T12:00:00.000Z'),
				('logs-only','org-1','ext-2','${PERIOD_START}'),
				('logs-latest','org-1','ext-1','2026-07-17T12:00:00.000Z'),
				('logs-end','org-1','ext-1','${PERIOD_END}'),
				('other-org','org-2','ext-9','2026-07-16T12:00:00.000Z'))
			INSERT INTO external_agent_attributions (
				id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at
			) SELECT id, org, principal, 'session', 'mcp_execution', id, 'executor', at FROM activity;
			WITH RECURSIVE calls(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM calls WHERE n < 3000)
			INSERT INTO external_agent_attributions (
				id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at
			) SELECT 'log-' || n, 'org-1', 'ext-1', 'session', 'mcp_execution', 'log-' || n,
				'executor', '${PERIOD_START}' FROM calls;
			ANALYZE external_agent_attributions;
		`);
		const plans: string[] = [];
		const sealed = openDatabase();
		sealed.exec(renderLogsDbSchema("log_partition"));
		sealed.exec(`INSERT INTO log_partition VALUES ('prior', 'sealed',
			'2026-05-01', '2026-06-30', '2026-06-30')`);
		configureLogStore(
			db,
			{
				// No receipts table: a read of this out-of-period partition would fail.
				LOGS_DB_2: createD1Facade(sealed),
				LOGS_DB: createD1Facade(logs, {
					onPrepare(query) {
						plans.push(sqliteQueryPlan(logs, query));
					},
				}),
			},
			[],
			postgresClientView(db),
		);
		const agents = await listActiveBillingAgents(db, ORG_PERIOD);
		expect(
			agents.map(({ id, lastActivityAt }) => [id, lastActivityAt]),
		).toEqual([
			["ext-2", PERIOD_START],
			["ext-1", "2026-07-17T12:00:00.000Z"],
			["ext-old", "2026-07-05T12:00:00.000Z"],
			["tedi-2", "2026-07-20T09:00:00.000Z"],
			["ext-3", "2026-07-19T12:00:00.000Z"],
			["tedi-1", "2026-07-11T10:00:00.000Z"],
		]);
		const coreQuery = queries.find(({ sql }) =>
			sql.includes('FROM "external_agent_attributions"'),
		)!;
		const corePlan = await postgresQueryPlan(engine, coreQuery);
		expect(corePlan).toContain(
			"Index Only Scan Backward using idx_external_agent_attribution_org_principal_occurred",
		);
		expect(corePlan).toMatch(
			/Index Cond: .*organization_id.*principal_id.*occurred_at.*occurred_at/,
		);
		const receiptReads = plans.flatMap((plan) =>
			plan
				.split("\n")
				.filter((step) =>
					/^(SEARCH|SCAN) (external_agent_attributions|receipt)\b/.test(step),
				),
		);
		expect(receiptReads).toEqual([
			"SEARCH external_agent_attributions USING COVERING INDEX idx_external_agent_attribution_org_principal_occurred (organization_id=?)",
			"SEARCH receipt USING COVERING INDEX idx_external_agent_attribution_org_principal_occurred (organization_id=? AND principal_id>?)",
			"SEARCH receipt USING COVERING INDEX idx_external_agent_attribution_org_principal_occurred (organization_id=? AND principal_id=? AND occurred_at>? AND occurred_at<?)",
		]);
	});

	it("charges nothing for an unpriced plan and applies volume pricing above its threshold", async () => {
		const { db, engine } = await setup();
		const unpriced = await getPlanAgentPricing(db, "growth-v1");
		expect(activeAgentsAmountMicros(3, unpriced)).toBe(0);
		await engine.exec(`UPDATE billing_plan_versions
			SET metadata='{"pricing":{"activeAgentMicros":15000000,"activeAgentVolume":{"aboveAgents":100,"micros":12000000}}}'
			WHERE id='growth-v1'`);
		const pricing = await getPlanAgentPricing(db, "growth-v1");
		// 100 agents at the base price, then 2 at the volume price.
		expect(activeAgentsAmountMicros(102, pricing)).toBe(1_524_000_000);
	});
});
