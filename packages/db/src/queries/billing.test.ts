import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { renderLogsDbSchema } from "../../scripts/logs-db-schema";
import { configureLogStore, createDbClient } from "../client";
import { kernelRuntimeRuns } from "../schema/cognitive-runtime";
import { skillRuns } from "../schema/cognitive";
import {
	externalAgentAttributions,
	externalAgentPrincipals,
} from "../schema/external-agent-identity";
import { tediCallCosts, tedis } from "../schema/tedis";
import { organizations } from "../schema/organizations";
import { auditEvents } from "../schema/audit-events";
import { providerModelRateVersions } from "../schema/provider-model-rates";
import {
	billingAccounts,
	billingCreditCaps,
	billingCreditConsumptions,
	billingCreditMeterOutbox,
	billingCreditNotices,
	billingMemberCreditNotices,
	billingMemberCreditTopUps,
	billingCreditTopUps,
	billingCreditUsageTotals,
	billingPlanVersions,
	billingProviderReconciliations,
	billingProviderUsage,
	billingServiceCreditReservations,
	billingTopUpPackVersions,
	billingUsageCharges,
	billingUsagePeriods,
	billingUsageQuarantines,
	billingUsageReservations,
	stripeWebhookEvents,
} from "../schema/billing";
import type { NewProviderExecutionAttemptRow } from "../schema/provider-executions";
import { createD1Facade } from "../test/d1-facade";
import { tableDdl } from "../test/schema-ddl";
import {
	admitCodeRun,
	getCreditPoolSnapshot,
	grantMemberCreditTopUp,
	grantTopUpCredits,
	listActiveTopUpPacks,
	listCreditNotices,
	listCreditSubjectUsage,
	listMemberCreditTopUps,
	resetCreditSubjectUsage,
	setAccountCredits,
	setCreditCaps,
	setPayAsYouGo,
} from "./billing/credit-pool";
import { listDailyCreditUsage } from "./billing/dashboard";
import { recordBillingProviderReconciliation } from "./billing/health";
import {
	claimStripeMeterOutbox,
	markStripeMeterOutboxFailed,
	STRIPE_METER_OUTBOX_MAX_ATTEMPTS,
} from "./billing/meter-outbox";
import {
	activateProviderCustomerBilling,
	getBillingEntitlement,
	getBillingEntitlementByStripeCustomerId,
	linkBillingAccountStripeCustomerIfUnbound,
} from "./billing/plans";
import { recordBillingProviderUsage } from "./billing/provider-usage";
import {
	estimateAiCredits,
	expireBillingReservations,
	reserveBillingUsage,
	UNPRICED_WORKERS_AI_HOLD_CREDITS,
} from "./billing/reservations";
import {
	recordWalletUsageCharge,
	settleBillingUsage,
} from "./billing/settlement";
import { postWalletFlush } from "./billing/wallet-flush";
import {
	applyStripeBillingWebhook,
	claimStripeWebhookEvent,
	hasNewerProcessedStripeWebhookEvent,
	markStripeWebhookEventFailed,
	markStripeWebhookEventProcessed,
} from "./billing/stripe-webhooks";
import {
	activeAgentsAmountMicros,
	getPlanAgentPricing,
	listActiveBillingAgents,
} from "./billing/active-agents";

const PERIOD_START = "2026-07-01T00:00:00.000Z";
const PERIOD_END = "2026-08-01T00:00:00.000Z";
/** 1 EUR = 1 USD keeps the arithmetic readable: 1 credit = 5,000 USD micros of provider cost. */
const PARITY_FX = JSON.stringify({
	microUsdPerEur: 1_000_000,
	source: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
	asOf: "2026-07-01",
});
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

function setup(onPrepare?: (query: string) => void) {
	const sqlite = openDatabase();
	sqlite.exec("PRAGMA foreign_keys = ON");
	for (const table of [
		organizations,
		providerModelRateVersions,
		billingPlanVersions,
		billingAccounts,
		billingUsageReservations,
		billingUsagePeriods,
		billingUsageCharges,
		billingUsageQuarantines,
		billingProviderUsage,
		billingServiceCreditReservations,
		billingTopUpPackVersions,
		billingCreditTopUps,
		billingCreditConsumptions,
		billingCreditUsageTotals,
		billingCreditCaps,
		billingCreditNotices,
		billingMemberCreditNotices,
		billingMemberCreditTopUps,
		billingCreditMeterOutbox,
		stripeWebhookEvents,
		billingProviderReconciliations,
		kernelRuntimeRuns,
		tediCallCosts,
		externalAgentPrincipals,
	]) {
		for (const statement of tableDdl(table)) sqlite.exec(statement);
	}
	// Parents not in this fixture (users, skill_entries, external_agent_sessions,
	// work_items): create the children without their foreign keys.
	for (const table of [
		tedis,
		auditEvents,
		skillRuns,
		externalAgentAttributions,
	]) {
		for (const statement of tableDdl(table, { foreignKeys: false }))
			sqlite.exec(statement);
	}
	const now = "2026-07-27T12:00:00.000Z";
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug, features)
			VALUES ('org-1', 'Org 1', 'org-1', '{"os":false}');
		INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('tedi-1', 'org-1', 'tedi-1', 'tedi-1');
		INSERT INTO billing_plan_versions (
			id, plan_key, version, status, name, currency, monthly_price_micros,
			annual_price_micros, max_tedis, max_cron_jobs_per_tedi,
			max_iterations_per_task, allow_overage, included_monthly_credits,
			credit_fx, metadata, effective_at, created_at
		) VALUES ('growth-v1','growth',1,'active','Growth','eur',
			200000000,2000000000,1,10,16,1,100,'${PARITY_FX}','{}','2026-01-01T00:00:00.000Z','${now}');
		INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode,
			stripe_environment, stripe_customer_id, overage_enabled,
			period_start, period_end, created_at, updated_at
		) VALUES ('org-1','growth-v1','active','stripe','live','cus_1',0,
			'${PERIOD_START}','${PERIOD_END}','${now}','${now}');
	`);
	// Each input or output token in the standard fixture costs 1 USD micro.
	publishRate(
		sqlite,
		"azure-openai",
		"gpt-5.6-terra",
		DEPLOYMENT_SCOPE,
		1_000_000,
	);
	return {
		db: createDbClient(createD1Facade(sqlite, { onPrepare })),
		sqlite,
		now,
	};
}

function publishRate(
	sqlite: DatabaseSync,
	provider: string,
	model: string,
	scope: string,
	microsPerMillion: number,
	effectiveFrom = "2026-01-01T00:00:00.000Z",
) {
	sqlite
		.prepare(`INSERT INTO provider_model_rate_versions (
		id, provider, model_id, deployment_scope, effective_from,
		input_microusd_per_million, output_microusd_per_million,
		cache_read_microusd_per_million, cache_write_microusd_per_million,
		currency, evidence_uri, evidence_digest, verified_at, published_at, published_by, change_reason
	) VALUES (:id, :provider, :model, :scope, :effectiveFrom, :rate, :rate, :rate, :rate,
		'USD', 'https://example.test/rates', 'digest', '2026-01-01T00:00:00.000Z',
		'2026-01-01T00:00:00.000Z', 'test', 'fixture')`)
		.run({
			id: `${provider}:${model}`,
			provider,
			model,
			scope,
			effectiveFrom,
			rate: microsPerMillion,
		});
}

function insertReservation(
	sqlite: DatabaseSync,
	{
		id,
		now,
		status = "reserved",
		credits = 0,
	}: {
		id: string;
		now: string;
		status?: "reserved" | "settled";
		credits?: number;
	},
) {
	sqlite
		.prepare(`INSERT INTO billing_usage_reservations (
		id, organization_id, plan_version_id, status, source, provider, model,
		estimated_input_tokens, estimated_output_tokens, estimated_charge_micros,
		credits, period_start, period_end, idempotency_key, expires_at, created_at, updated_at
	) VALUES (:id, 'org-1', 'growth-v1', :status, 'operator', 'azure-openai', 'gpt-5.6-terra',
		0, 0, 0, :credits, '${PERIOD_START}', '${PERIOD_END}', 'test:' || :id,
		'2026-07-27T12:10:00.000Z', :now, :now)`)
		.run({ id, now, status, credits });
}

type BillingDb = ReturnType<typeof setup>["db"];
type ReservationInput = Parameters<typeof reserveBillingUsage>[1];

function reserve(
	db: BillingDb,
	{
		id,
		now,
		...overrides
	}: Pick<ReservationInput, "id" | "now"> & Partial<ReservationInput>,
) {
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

function settle(
	db: BillingDb,
	id: string,
	reservationId: string,
	cost: number,
	now: string,
) {
	return settleBillingUsage(db, {
		...usageCharge(id, now, cost),
		reservationId,
	});
}

function creditPool(db: BillingDb, now: string) {
	return getCreditPoolSnapshot(db, { organizationId: "org-1", now });
}

it("groups recorded credits by UTC day and kind within the tenant and the requested window", async () => {
	const { db, sqlite } = setup();
	sqlite
		.prepare("INSERT INTO organizations (id, name, slug) VALUES (?, ?, ?)")
		.run("other-org", "Other", "other-org");
	const insert = sqlite.prepare(`
		INSERT INTO billing_credit_consumptions
			(id, organization_id, kind, source_ref, period_start, period_end, credits,
			 included_credits, top_up_credits, payg_credits, payg_charge_micros, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)
	`);
	const rows = [
		["org-1", "ai", 2, "2026-07-27T00:00:00.000Z"],
		["org-1", "ai", 3, "2026-07-27T23:59:59.999Z"],
		["org-1", "service", 1, "2026-07-27T14:00:00.000Z"],
		["org-1", "code_run", 1, "2026-07-28T08:00:00.000Z"],
		["org-1", "ai", 7, "2026-07-26T23:59:59.999Z"],
		["org-1", "ai", 7, "2026-07-29T00:00:00.000Z"],
		["other-org", "ai", 7, "2026-07-27T12:00:00.000Z"],
	] as const;
	for (const [index, [org, kind, credits, createdAt]] of rows.entries()) {
		insert.run(
			String(index),
			org,
			kind,
			String(index),
			PERIOD_START,
			PERIOD_END,
			credits,
			credits,
			createdAt,
		);
	}
	expect(
		await listDailyCreditUsage(db, {
			organizationId: "org-1",
			from: "2026-07-27T00:00:00.000Z",
			to: "2026-07-29T00:00:00.000Z",
		}),
	).toEqual([
		{ day: "2026-07-27", kind: "ai", credits: 5 },
		{ day: "2026-07-27", kind: "service", credits: 1 },
		{ day: "2026-07-28", kind: "code_run", credits: 1 },
	]);
});

describe("organization credit pool", () => {
	it("draws credits once from the wallet flush and keeps the usage receipt separate", async () => {
		const { db, sqlite, now } = setup();
		const before = await creditPool(db, now);
		await recordWalletUsageCharge(db, {
			...usageCharge("charge-1", now, 15_000),
			holdId: "hold-1",
			credits: 3,
			periodStart: PERIOD_START,
			periodEnd: PERIOD_END,
		});
		expect(
			sqlite
				.prepare(
					"SELECT id, reservation_id, credits, json_extract(metadata, '$.walletHoldId') AS hold FROM billing_usage_charges",
				)
				.all(),
		).toEqual([
			{ id: "charge-1", reservation_id: null, credits: 3, hold: "hold-1" },
		]);
		expect((await creditPool(db, now))?.availableCredits).toBe(
			before?.availableCredits,
		);

		const flush = {
			organizationId: "org-1",
			flushId: "org-1:1",
			now,
			groups: [
				{
					key: "member-1",
					kind: "ai" as const,
					tediId: null,
					userId: "user-1",
					periodStart: PERIOD_START,
					periodEnd: PERIOD_END,
					credits: 3,
					anonymousLoads: 3,
					namedLoads: 0,
					runs: 3,
					firstAt: now,
				},
			],
		};
		await postWalletFlush(db, flush);
		await postWalletFlush(db, flush);
		const after = await creditPool(db, now);
		expect(before!.availableCredits - after!.availableCredits).toBe(3);
		expect(
			await listCreditSubjectUsage(db, {
				organizationId: "org-1",
				periodStart: PERIOD_START,
				subjectKind: "member",
			}),
		).toEqual([
			expect.objectContaining({ subjectKey: "user-1", usedCredits: 3 }),
		]);
	});

	it("settles the actual rounded cost once and releases the hold", async () => {
		const { db, sqlite, now } = setup();
		expect(await reserve(db, { id: "r1", now })).toMatchObject({
			allowed: true,
			reservation: { credits: 2 },
		});
		expect((await creditPool(db, now))?.heldCredits).toBe(2);

		// 25,001 USD micros at parity: ceil(EUR 0.025001 × 2 / EUR 0.01).
		await settle(db, "c1", "r1", 25_001, now);
		expect(await creditPool(db, now)).toMatchObject({
			usedCredits: 6,
			includedUsedCredits: 6,
			heldCredits: 0,
			breakdown: { ai: 6, toolRuns: 0, services: 0 },
			availableCredits: 94,
		});
		await settle(db, "c1", "r1", 25_001, now);
		expect((await creditPool(db, now))?.usedCredits).toBe(6);
		expect(
			sqlite.prepare("SELECT credits FROM billing_usage_charges").all(),
		).toEqual([{ credits: 6 }]);
	});

	it("refuses a second hold when the first consumes the entire credit allowance", async () => {
		const { db, now } = setup();
		expect(
			await reserve(db, { id: "full", now, estimatedInputTokens: 500_000 }),
		).toMatchObject({ allowed: true, reservation: { credits: 100 } });
		expect(await reserve(db, { id: "over", now })).toMatchObject({
			allowed: false,
			code: "monthly_credit_limit_reached",
		});
	});

	it("spends included credits first, then the soonest-expiring top-up, then pay-as-you-go", async () => {
		const { db, sqlite, now } = setup();
		for (const [id, credits, expiresAt] of [
			["late", 30, "2027-07-01T00:00:00.000Z"],
			["early", 20, "2027-01-01T00:00:00.000Z"],
		] as const) {
			await grantTopUpCredits(db, {
				id,
				organizationId: "org-1",
				credits,
				expiresAt,
				now,
				sourceType: "operator_grant",
				idempotencyKey: id,
			});
		}
		await setPayAsYouGo(db, {
			organizationId: "org-1",
			enabled: true,
			monthlyCapMicros: 1_000_000,
			now,
		});
		expect((await creditPool(db, now))?.availableCredits).toBe(100 + 50 + 100);
		// 140 credits: 100 included, 20 early top-up, 20 of the late top-up.
		insertReservation(sqlite, { id: "r1", credits: 0, now });
		await settle(db, "c1", "r1", 700_000, now);
		expect(
			sqlite
				.prepare(
					"SELECT id, consumed_credits AS used FROM billing_credit_top_ups ORDER BY id",
				)
				.all(),
		).toEqual([
			{ id: "early", used: 20 },
			{ id: "late", used: 20 },
		]);
		// 20 more: 10 late top-up, 10 pay-as-you-go at EUR 0.01.
		insertReservation(sqlite, { id: "r2", credits: 0, now });
		await settle(db, "c2", "r2", 100_000, now);
		const snapshot = await creditPool(db, now);
		expect(snapshot).toMatchObject({
			usedCredits: 160,
			includedUsedCredits: 100,
			topUpUsedCredits: 50,
			topUpCredits: 0,
			payAsYouGo: { enabled: true, spentMicros: 100_000, usedCredits: 10 },
			availableCredits: 90,
		});
		// The Stripe account meters exactly the pay-as-you-go credits.
		expect(
			sqlite
				.prepare("SELECT quantity, event_name FROM billing_credit_meter_outbox")
				.all(),
		).toEqual([{ quantity: 10, event_name: "tedix_credits" }]);
	});

	it("raises the 80% and 100% notices once per period", async () => {
		const { db, sqlite, now } = setup();
		insertReservation(sqlite, { id: "r1", now });
		await settle(db, "c1", "r1", 400_000, now);
		expect(
			await listCreditNotices(db, {
				organizationId: "org-1",
				periodStart: PERIOD_START,
			}),
		).toEqual([{ threshold: 80, reachedAt: now }]);
		insertReservation(sqlite, { id: "r2", now });
		await settle(db, "c2", "r2", 100_000, now);
		insertReservation(sqlite, { id: "r3", now });
		await settle(db, "c3", "r3", 5_000, "2026-07-28T00:00:00.000Z");
		expect(
			await listCreditNotices(db, {
				organizationId: "org-1",
				periodStart: PERIOD_START,
			}),
		).toEqual([
			{ threshold: 80, reachedAt: now },
			{ threshold: 100, reachedAt: now },
		]);
	});

	it("enforces tedi holds and member tool-run caps without charging replays", async () => {
		const { db, now } = setup();
		await setCreditCaps(db, {
			organizationId: "org-1",
			caps: [
				{ subjectKind: "tedi", subjectKey: "tedi-1", monthlyCapCredits: 3 },
				{ subjectKind: "member", subjectKey: "user-1", monthlyCapCredits: 2 },
			],
			updatedBy: "admin",
			now,
		});
		expect(
			await reserve(db, { id: "t1", now, tediId: "tedi-1" }),
		).toMatchObject({ allowed: true });
		expect(
			await reserve(db, { id: "t2", now, tediId: "tedi-1" }),
		).toMatchObject({
			allowed: false,
			code: "tedi_monthly_credit_cap_reached",
		});
		const run = (executionId: string) =>
			admitCodeRun(db, {
				organizationId: "org-1",
				executionId,
				userId: "user-1",
				credits: 1,
				now,
			});
		expect(await run("run-1")).toMatchObject({
			allowed: true,
			replayed: false,
		});
		expect(await run("run-1")).toMatchObject({ allowed: true, replayed: true });
		expect((await run("run-2")).allowed).toBe(true);
		expect(await run("run-3")).toEqual({
			allowed: false,
			code: "member_monthly_credit_cap_reached",
		});
		expect((await creditPool(db, now))?.breakdown).toEqual({
			ai: 0,
			toolRuns: 2,
			services: 0,
		});
	});

	it("resets a capped tedi's period usage without changing the pool, audited", async () => {
		const { db, sqlite, now } = setup();
		await setCreditCaps(db, {
			organizationId: "org-1",
			caps: [
				{ subjectKind: "tedi", subjectKey: "tedi-1", monthlyCapCredits: 2 },
			],
			updatedBy: "admin",
			now,
		});
		const run = (executionId: string) =>
			admitCodeRun(db, {
				organizationId: "org-1",
				executionId,
				tediId: "tedi-1",
				credits: 1,
				now,
			});
		expect((await run("run-1")).allowed).toBe(true);
		expect((await run("run-2")).allowed).toBe(true);
		expect(await run("run-3")).toEqual({
			allowed: false,
			code: "tedi_monthly_credit_cap_reached",
		});
		const before = await creditPool(db, now);
		const reset = await resetCreditSubjectUsage(db, {
			id: "reset-1",
			organizationId: "org-1",
			periodStart: before!.periodStart,
			subjectKind: "tedi",
			subjectKey: "tedi-1",
			actor: { id: "owner-1", type: "user" },
			now,
		});
		expect(reset).toEqual({ previousUsedCredits: 2 });
		const after = await creditPool(db, now);
		expect(after?.usedCredits).toBe(before?.usedCredits);
		expect(after?.remainingIncludedCredits).toBe(
			before?.remainingIncludedCredits,
		);
		expect((await run("run-3")).allowed).toBe(true);
		expect(
			sqlite
				.prepare(
					"SELECT action, resource_id AS resourceId, actor_id AS actorId FROM audit_events",
				)
				.all(),
		).toEqual([
			{
				action: "billing.credit_usage_reset",
				resourceId: "tedi-1",
				actorId: "owner-1",
			},
		]);
		// A stale period refuses the reset and leaves usage alone.
		expect(
			await resetCreditSubjectUsage(db, {
				id: "reset-2",
				organizationId: "org-1",
				periodStart: "2000-01-01T00:00:00.000Z",
				subjectKind: "tedi",
				subjectKey: "tedi-1",
				actor: { id: "owner-1", type: "user" },
				now,
			}),
		).toBeNull();
	});

	it("applies the member cap to AI calls a member starts, and only org and tedi limits without one", async () => {
		const { db, now } = setup();
		await setCreditCaps(db, {
			organizationId: "org-1",
			caps: [
				{ subjectKind: "member", subjectKey: "user-1", monthlyCapCredits: 3 },
			],
			updatedBy: "admin",
			now,
		});
		// 2 credits held for user-1; another 2 would pass the member's cap of 3.
		expect(
			await reserve(db, { id: "m1", now, tediId: "tedi-1", userId: "user-1" }),
		).toMatchObject({ allowed: true, reservation: { credits: 2 } });
		expect(
			await reserve(db, { id: "m2", now, tediId: "tedi-1", userId: "user-1" }),
		).toMatchObject({
			allowed: false,
			code: "member_monthly_credit_cap_reached",
		});
		// Scheduled work has no member: only the pool and tedi limits apply.
		expect(
			await reserve(db, { id: "s1", now, tediId: "tedi-1" }),
		).toMatchObject({ allowed: true });
		// Another member is not held to user-1's cap.
		expect(
			await reserve(db, { id: "o1", now, userId: "user-2" }),
		).toMatchObject({ allowed: true });
		// Settlement adds the actual cost to the member's running total.
		await settle(db, "mc1", "m1", 10_000, now);
		await settle(db, "sc1", "s1", 10_000, now);
		expect(
			await listCreditSubjectUsage(db, {
				organizationId: "org-1",
				periodStart: PERIOD_START,
				subjectKind: "member",
			}),
		).toEqual([
			{
				subjectKey: "user-1",
				usedCredits: 2,
				monthlyCapCredits: 3,
				usesDefaultCap: false,
				topUpCredits: 0,
			},
		]);
		expect(
			(
				await getCreditPoolSnapshot(db, {
					organizationId: "org-1",
					now,
					subject: { userId: "user-1" },
				})
			)?.memberUsedCredits,
		).toBe(2);
	});

	it("lets an operator override included credits with an audited entitlement bump", async () => {
		const { db, sqlite, now } = setup();
		const result = await setAccountCredits(db, {
			organizationId: "org-1",
			includedCreditsOverride: 1_000_000,
			reason: "contract",
			actor: { id: "operator-1", type: "user" },
			now,
		});
		expect(result).toEqual({ entitlementVersion: 2, previous: null });
		expect((await creditPool(db, now))?.includedCredits).toBe(1_000_000);
		expect(
			sqlite
				.prepare("SELECT action, resource_id AS resourceId FROM audit_events")
				.all(),
		).toEqual([
			{ action: "billing.included_credits_set", resourceId: "org-1" },
		]);
	});

	it("refuses pricing when no governed rate resolves", async () => {
		const { db, now } = setup();
		const decision = await reserve(db, {
			id: "unpriced",
			model: "unknown-model",
			now,
		});
		expect(decision).toMatchObject({
			allowed: false,
			code: "pricing_unavailable",
		});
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
			const { db, sqlite, now } = setup();
			const model = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
			const effectiveFrom = "2026-07-28T00:00:00.000Z";
			publishRate(
				sqlite,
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
				expect(
					await reserve(db, {
						id: at,
						now: at,
						provider: "workers-ai",
						model,
						deploymentScope: WORKERS_AI_SCOPE,
					}),
				).toMatchObject({ allowed: true, reservation: { credits } });
			}
		});

		// Auto Router admission happens before it picks a model, so the hold
		// covers the dearest model the admitted routing allows.
		it("prices the Auto Router at its most expensive allowed model", async () => {
			const { db, sqlite, now } = setup();
			const kimi = "@cf/moonshotai/kimi-k2.7-code";
			const llama = "@cf/meta/llama-3.1-8b-instruct-fast";
			publishRate(sqlite, "workers-ai", kimi, WORKERS_AI_SCOPE, 4_000_000);
			publishRate(sqlite, "workers-ai", llama, WORKERS_AI_SCOPE, 500_000);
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
		});
	});

	it("lists active top-up packs smallest first", async () => {
		const { db, sqlite, now } = setup();
		sqlite.exec(`
			INSERT INTO billing_top_up_pack_versions (
				id, pack_key, version, status, name, currency, price_micros, credits,
				valid_months, stripe_environment, stripe_lookup_key, effective_at, created_at
			)
			SELECT id, pack, version, 'active', pack, 'eur', credits * 10000, credits,
				12, 'live', id, '${now}', '${now}'
			FROM (
				SELECT 'pack-5000-1' AS id, 'credits-5000' AS pack, 1 AS version, 5000 AS credits
				UNION ALL SELECT 'pack-1000-1', 'credits-1000', 1, 1000
				UNION ALL SELECT 'pack-1000-2', 'credits-1000', 2, 1000
			)
		`);
		expect(
			(await listActiveTopUpPacks(db, { stripeEnvironment: "live", now })).map(
				(pack) => pack.id,
			),
		).toEqual(["pack-1000-2", "pack-5000-1"]);
	});
});

describe("billing admission and settlement", () => {
	it("resolves a Stripe customer only in its environment and never rebinds it", async () => {
		const { db } = setup();
		await expect(getBillingEntitlement(db, "missing-org")).resolves.toBeNull();
		await expect(
			getBillingEntitlementByStripeCustomerId(db, "cus_1", "live"),
		).resolves.toMatchObject({
			account: { organizationId: "org-1", stripeCustomerId: "cus_1" },
			plan: { planKey: "growth" },
		});
		await expect(
			getBillingEntitlementByStripeCustomerId(db, "cus_1", "test"),
		).resolves.toBeNull();
		await expect(
			linkBillingAccountStripeCustomerIfUnbound(db, {
				organizationId: "org-1",
				stripeCustomerId: "cus_1",
				stripeEnvironment: "live",
				now: "2026-07-27T12:01:00.000Z",
			}),
		).resolves.toBe(true);
		await expect(
			linkBillingAccountStripeCustomerIfUnbound(db, {
				organizationId: "org-1",
				stripeCustomerId: "cus_other",
				stripeEnvironment: "live",
				now: "2026-07-27T12:02:00.000Z",
			}),
		).resolves.toBe(false);
	});

	it("records provider-authoritative variance without relabeling estimated rows", async () => {
		const { db, sqlite, now } = setup();
		insertReservation(sqlite, { id: "reservation-reconcile", now });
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
			providerCostMicros: 8_000,
			varianceMicros: 6_000,
			usageRowCount: 1,
			metadata: { ledgerCredits: 1 },
		});
		expect(
			sqlite
				.prepare(
					"SELECT provider_cost_quality AS quality, provider_reconciled_at AS reconciledAt FROM billing_usage_charges WHERE id='charge-reconcile'",
				)
				.get(),
		).toEqual({ quality: "estimated", reconciledAt: now });
	});

	it.each([
		[-10, 20],
		[20, -10],
		[0.5, 0.5],
		[Number.MAX_SAFE_INTEGER, 1],
	])(
		"rejects invalid token partitions %s/%s before financial writes",
		async (inputTokens, outputTokens) => {
			const { db, sqlite, now } = setup();
			insertReservation(sqlite, { id: "reservation-invalid-tokens", now });
			await expect(
				settleBillingUsage(db, {
					...usageCharge("charge-invalid-tokens", now, 0),
					reservationId: "reservation-invalid-tokens",
					inputTokens,
					outputTokens,
				}),
			).rejects.toThrow("Settled usage requires non-negative safe integers");
			expect(
				sqlite
					.prepare(
						"SELECT status FROM billing_usage_reservations WHERE id='reservation-invalid-tokens'",
					)
					.get(),
			).toEqual({ status: "reserved" });
			for (const table of [
				"billing_usage_periods",
				"billing_usage_charges",
				"billing_credit_consumptions",
				"billing_credit_meter_outbox",
			]) {
				expect(
					sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get(),
				).toEqual({ count: 0 });
			}
		},
	);
	it("fails closed when customer settlement has no admission reservation", async () => {
		const { db, now } = setup();
		await expect(
			settleBillingUsage(db, {
				...usageCharge("charge-unreserved", now, 1),
				source: "system",
			}),
		).rejects.toThrow(
			"billingReservationId is required for customer usage settlement",
		);
	});

	it("records provider-specific units without enabling customer metering", async () => {
		const { db, now } = setup();
		const input = {
			id: "provider-usage-1",
			organizationId: "org-1",
			gatewayLogId: "voice-gateway-1",
			provider: "workers-ai",
			model: "@cf/deepgram/aura-1",
			usageKind: "voice_tts",
			unit: "characters",
			quantity: 42,
			providerCostMicros: 0,
			providerCostQuality: "gateway_reported",
			occurredAt: now,
			now,
		} satisfies Parameters<typeof recordBillingProviderUsage>[1];
		expect(await recordBillingProviderUsage(db, input)).toMatchObject({
			quantity: 42,
			customerMeteringReady: false,
		});
		const duplicate = await recordBillingProviderUsage(db, {
			...input,
			id: "provider-usage-duplicate",
		});
		expect(duplicate.id).toBe(input.id);
	});

	it("leases, retries, deduplicates, and orders Stripe webhook receipts", async () => {
		const { db, now } = setup();
		const input = {
			eventId: "evt-old",
			eventType: "customer.subscription.updated",
			entityKey: "sub-1",
			eventCreatedAt: 100,
			now,
			leaseExpiresAt: "2099-01-01T00:00:00.000Z",
		};
		const first = await claimStripeWebhookEvent(db, input);
		expect(first.claimed).toBe(true);
		expect((await claimStripeWebhookEvent(db, input)).claimed).toBe(false);
		await markStripeWebhookEventFailed(db, {
			...first.event,
			error: "temporary Stripe read failure",
			now,
		});

		const retry = await claimStripeWebhookEvent(db, input);
		expect(retry).toMatchObject({
			claimed: true,
			event: { attemptCount: 2, status: "processing" },
		});
		const process = (event: typeof first.event) =>
			markStripeWebhookEventProcessed(db, {
				...event,
				outcome: "applied",
				now,
			});
		expect(await process(first.event)).toBe(false);
		expect(await process(retry.event)).toBe(true);

		const newer = await claimStripeWebhookEvent(db, {
			...input,
			eventId: "evt-new",
			eventType: "customer.subscription.deleted",
			eventCreatedAt: 200,
		});
		await process(newer.event);
		expect(await hasNewerProcessedStripeWebhookEvent(db, input)).toBe(true);
	});

	it("fences customer billing and feature writes against newer events and expired leases", async () => {
		const { db, now, sqlite } = setup();
		const entitlement = await getBillingEntitlement(db, "org-1");
		if (!entitlement) throw new Error("Missing billing fixture");
		const input = {
			account: entitlement.account,
			applyPlanFeatures: true,
			planKey: "growth",
			status: "cancelled",
			stripeEnvironment: "live",
			stripeCustomerId: "cus_1",
			periodStart: PERIOD_START,
			periodEnd: PERIOD_END,
			now,
		} as const;
		const leaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
		const older = await claimStripeWebhookEvent(db, {
			eventId: "evt-old",
			eventType: "invoice.paid",
			entityKey: "invoice:in_1",
			eventCreatedAt: 100,
			now,
			leaseExpiresAt,
		});
		const newer = await claimStripeWebhookEvent(db, {
			eventId: "evt-new",
			eventType: "customer.subscription.deleted",
			entityKey: "sub:sub_1",
			eventCreatedAt: 200,
			now,
			leaseExpiresAt,
		});
		expect(await applyStripeBillingWebhook(db, newer.event, input)).toBe(
			"applied",
		);
		const features = () =>
			sqlite
				.prepare(
					"SELECT features, updated_at FROM organizations WHERE id = 'org-1'",
				)
				.get();
		const appliedFeatures = features();
		expect(appliedFeatures).toMatchObject({ updated_at: now });
		expect(JSON.parse(String(appliedFeatures?.features))).toMatchObject({
			os: false,
		});
		const outdatedInput = {
			...input,
			status: "active",
			now: "2026-07-28T00:00:00.000Z",
		} as const;
		expect(
			await applyStripeBillingWebhook(db, older.event, outdatedInput),
		).toBe("skipped_stale");

		const expired = await claimStripeWebhookEvent(db, {
			eventId: "evt-expired",
			eventType: "customer.subscription.updated",
			entityKey: "sub:sub_1",
			eventCreatedAt: 300,
			now,
			leaseExpiresAt: "2000-01-01T00:00:00.000Z",
		});
		const current = await getBillingEntitlement(db, "org-1");
		if (!current) throw new Error("Missing billing fixture");
		expect(
			await markStripeWebhookEventProcessed(db, {
				...expired.event,
				outcome: "applied",
				now,
			}),
		).toBe(false);
		await expect(
			applyStripeBillingWebhook(db, expired.event, {
				...outdatedInput,
				account: current.account,
			}),
		).rejects.toThrow("Stripe webhook lease or billing account changed");
		const retry = await claimStripeWebhookEvent(db, {
			...expired.event,
			now,
			leaseExpiresAt,
		});
		sqlite.exec(`CREATE TRIGGER reject_billing_projection BEFORE UPDATE ON billing_accounts
			BEGIN SELECT RAISE(ABORT, 'billing projection failed'); END`);
		await expect(
			applyStripeBillingWebhook(db, retry.event, {
				...outdatedInput,
				account: current.account,
			}),
		).rejects.toThrow("billing projection failed");
		expect(
			sqlite
				.prepare(
					"SELECT status, outcome FROM stripe_webhook_events WHERE event_id = ?",
				)
				.get(retry.event.eventId),
		).toMatchObject({ status: "processing", outcome: null });
		expect(await getBillingEntitlement(db, "org-1")).toEqual(current);
		expect(current.account).toMatchObject({
			status: "cancelled",
			entitlementVersion: entitlement.account.entitlementVersion + 1,
			stripeWebhookEventCreatedAt: 200,
		});
		expect(features()).toEqual(appliedFeatures);
	});
});

describe("stripe meter outbox dead-letter", () => {
	function seedOutboxRow(
		sqlite: DatabaseSync,
		now: string,
		attemptCount: number,
		stripeEnvironment: "test" | "live" = "live",
	) {
		sqlite
			.prepare(
				`INSERT INTO billing_credit_consumptions (
					id, organization_id, kind, source_ref, period_start, period_end,
					credits, included_credits, top_up_credits, payg_credits,
					payg_charge_micros, created_at
				) VALUES ('consumption-x', 'org-1', 'code_run', 'run-x', ?, ?,
					10, 0, 0, 10, 100000, ?)`,
			)
			.run(PERIOD_START, PERIOD_END, now);
		sqlite
			.prepare(
				`INSERT INTO billing_credit_meter_outbox (
					id, organization_id, consumption_id, stripe_customer_id,
					stripe_environment, event_name,
					quantity, idempotency_key, status, attempt_count, next_attempt_at,
					created_at, updated_at
				) VALUES ('outbox-1', 'org-1', 'consumption-x', 'cus_1', ?, 'tedix_credits',
					10, 'credit-meter:consumption-x', 'pending', ?, ?, ?, ?)`,
			)
			.run(stripeEnvironment, attemptCount, now, now, now);
	}

	it.each([
		{
			attempts: STRIPE_METER_OUTBOX_MAX_ATTEMPTS - 2,
			status: "failed",
			retryCount: 1,
		},
		{
			attempts: STRIPE_METER_OUTBOX_MAX_ATTEMPTS - 1,
			status: "dead",
			retryCount: 0,
		},
	])(
		"marks the failed meter event $status and makes it claimable $retryCount times",
		async ({ attempts, status, retryCount }) => {
			const { db, sqlite, now } = setup();
			seedOutboxRow(sqlite, now, attempts);
			const claim = {
				now,
				leaseExpiresAt: "2099-01-01T00:00:00.000Z",
				limit: 10,
			};
			expect(await claimStripeMeterOutbox(db, claim)).toHaveLength(1);
			await markStripeMeterOutboxFailed(db, {
				id: "outbox-1",
				error: "Stripe failure",
				nextAttemptAt: now,
				now,
			});
			expect(
				sqlite
					.prepare(
						"SELECT status, attempt_count AS attempts FROM billing_credit_meter_outbox WHERE id = 'outbox-1'",
					)
					.get(),
			).toEqual({ status, attempts: attempts + 1 });
			expect(await claimStripeMeterOutbox(db, claim)).toHaveLength(retryCount);
		},
	);

	it("never claims a row from the other Stripe environment", async () => {
		const { db, sqlite, now } = setup();
		seedOutboxRow(sqlite, now, 0, "test");
		const claim = {
			now,
			leaseExpiresAt: "2099-01-01T00:00:00.000Z",
			limit: 10,
		};
		expect(
			await claimStripeMeterOutbox(db, { ...claim, stripeEnvironment: "live" }),
		).toEqual([]);
		expect(
			await claimStripeMeterOutbox(db, { ...claim, stripeEnvironment: "test" }),
		).toHaveLength(1);
	});
});

it("automatic customer billing activation is fenced and preserves period and usage", async () => {
	const { db, sqlite, now } = setup();
	sqlite.exec(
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
	let account = (await getBillingEntitlement(db, "org-1"))!.account;
	expect(account).toMatchObject({
		status: "active",
		billingMode: "internal",
		entitlementVersion: 2,
		periodStart: "2026-07-01T00:00:00.000Z",
		periodEnd: "2026-08-01T00:00:00.000Z",
	});
	sqlite.exec("UPDATE billing_accounts SET status='suspended'");
	await activateProviderCustomerBilling(db, input);
	account = (await getBillingEntitlement(db, "org-1"))!.account;
	expect(account.status).toBe("suspended");
	expect(account.entitlementVersion).toBe(2);
});

function queryPlan(sqlite: DatabaseSync, query: string) {
	return sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
		.map((row) => String(row.detail));
}

describe("billing reservation query budgets", () => {
	it.each([
		"2026-07-01T00:00:00.000Z",
		"2026-08-01T00:00:00.123Z",
		"2026-08-01T02:00:00.123+02:00",
	])("preserves expiry and period totals at %s", async (at) => {
		const { db, sqlite, now } = setup();
		const second = Math.floor(Date.parse(at) / 1000) * 1000;
		for (const [id, expiry, status, start, end] of [
			["expired", second - 1, "reserved", "2026-07-01", "2026-08-01"],
			["same-second", second + 500, "reserved", "2026-07-01", "2026-08-01"],
			["live", second + 1000, "reserved", "2026-07-01", "2026-08-01"],
			["live-2", second + 2000, "reserved", "2026-07-01", "2026-08-01"],
			["settled", second + 1000, "settled", "2026-07-01", "2026-08-01"],
			["prior-period", second + 1000, "reserved", "2026-06-01", "2026-08-01"],
			["next-period", second + 1000, "reserved", "2026-07-01", "2026-09-01"],
		] as const) {
			insertReservation(sqlite, { id, now, credits: 25 });
			sqlite
				.prepare(`UPDATE billing_usage_reservations SET expires_at=?, status=?,
				period_start=?, period_end=? WHERE id=?`)
				.run(
					new Date(expiry).toISOString(),
					status,
					`${start}T00:00:00.000Z`,
					`${end}T00:00:00.000Z`,
					id,
				);
		}
		expect(await creditPool(db, at)).toMatchObject({
			heldCredits: 50,
			availableCredits: 50,
		});
	});

	it("aggregates reservations once through the org/status/expiry index range", async () => {
		let query = "";
		const { db, sqlite, now } = setup((sql) => {
			query = sql;
		});
		await creditPool(db, now);
		const plan = queryPlan(sqlite, query);
		const searches = plan.filter((line) =>
			/SEARCH (?:held_ai|billing_usage_reservations) USING INDEX idx_billing_reservation_org_status/.test(
				line,
			),
		);
		// The pool hold, plus the tedi and member holds read only under a cap.
		expect(searches.length).toBeGreaterThanOrEqual(1);
		for (const search of searches)
			expect(search).toMatch(
				/organization_id=\? AND status=\? AND expires_at>\?/,
			);
		expect(
			plan.some((line) =>
				/SCAN (?:held_ai\b|billing_usage_reservations\b)/.test(line),
			),
		).toBe(false);
	});

	it("expires at most 500 reservations per tick and converges without touching live or settled rows", async () => {
		let query = "";
		const { db, sqlite, now } = setup((sql) => {
			query = sql;
		});
		for (let index = 0; index < 503; index++) {
			insertReservation(sqlite, { id: `expired-${index}`, now });
		}
		sqlite
			.prepare("UPDATE billing_usage_reservations SET expires_at=?")
			.run(now);
		insertReservation(sqlite, { id: "live", now });
		insertReservation(sqlite, { id: "settled", now, status: "settled" });
		expect(await expireBillingReservations(db, now)).toBe(500);
		const plan = queryPlan(sqlite, query);
		expect(
			plan.some((line) =>
				/SEARCH billing_usage_reservations USING INDEX idx_billing_reservation_status_expiry \(status=\? AND expires_at<\?\)/.test(
					line,
				),
			),
		).toBe(true);
		expect(
			plan.some((line) => /SCAN billing_usage_reservations/.test(line)),
		).toBe(false);
		expect(await expireBillingReservations(db, now)).toBe(3);
		expect(await expireBillingReservations(db, now)).toBe(0);
		expect(
			sqlite
				.prepare(
					"SELECT id, status FROM billing_usage_reservations WHERE status!='expired' ORDER BY id",
				)
				.all(),
		).toEqual([
			{ id: "live", status: "reserved" },
			{ id: "settled", status: "settled" },
		]);
	});

	it("caps a member at the org default, alerts at 80% and 100%, and reopens after an admin top-up", async () => {
		const { db, sqlite, now } = setup();
		// The org's default member cap applies to every member.
		await setCreditCaps(db, {
			organizationId: "org-1",
			caps: [],
			defaultMemberCapCredits: 10,
			updatedBy: "admin-1",
			now,
		});
		const memberNotices = () =>
			sqlite
				.prepare(
					"SELECT user_id, threshold FROM billing_member_credit_notices ORDER BY threshold",
				)
				.all();
		const run = (id: string, credits: number) =>
			admitCodeRun(db, {
				organizationId: "org-1",
				executionId: id,
				userId: "member-1",
				credits,
				now,
			});

		expect((await run("run-1", 8)).allowed).toBe(true);
		expect(memberNotices()).toEqual([{ user_id: "member-1", threshold: 80 }]);
		expect((await run("run-2", 2)).allowed).toBe(true);
		expect(memberNotices()).toEqual([
			{ user_id: "member-1", threshold: 80 },
			{ user_id: "member-1", threshold: 100 },
		]);
		const refused = {
			allowed: false,
			code: "member_monthly_credit_cap_reached",
		};
		expect(await run("run-3", 1)).toEqual(refused);

		const topUp = {
			id: "top-up-1",
			organizationId: "org-1",
			periodStart: PERIOD_START,
			userId: "member-1",
			credits: 5,
			grantedBy: "admin-1",
			reason: "Ship the launch",
			idempotencyKey: "top-up:member-1:1",
			now,
		};
		await grantMemberCreditTopUp(db, topUp);
		const replay = await grantMemberCreditTopUp(db, {
			...topUp,
			id: "top-up-2",
		});
		expect(replay.id).toBe(topUp.id);
		expect((await run("run-4", 5)).allowed).toBe(true);
		expect(await run("run-5", 1)).toEqual(refused);

		// The top-up is recorded in history with who granted it.
		expect(
			await listMemberCreditTopUps(db, {
				organizationId: "org-1",
				periodStart: PERIOD_START,
				userId: "member-1",
			}),
		).toMatchObject([
			{ credits: 5, grantedBy: "admin-1", reason: "Ship the launch" },
		]);
		expect(
			sqlite
				.prepare(
					"SELECT actor_id, action, resource_id FROM audit_events WHERE action='billing.member_credit_top_up'",
				)
				.all(),
		).toEqual([
			{
				actor_id: "admin-1",
				action: "billing.member_credit_top_up",
				resource_id: "top-up-1",
			},
		]);

		// The member's row reports the default cap and the top-up credits.
		const usage = await listCreditSubjectUsage(db, {
			organizationId: "org-1",
			periodStart: PERIOD_START,
			subjectKind: "member",
		});
		expect(usage).toEqual([
			{
				subjectKey: "member-1",
				usedCredits: 15,
				monthlyCapCredits: 10,
				usesDefaultCap: true,
				topUpCredits: 5,
			},
		]);
	});
});

describe("active billing agents", () => {
	it("counts distinct agents with activity in the tenant and billing period", async () => {
		const { db, sqlite } = setup();
		sqlite.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-2','Org 2','org-2');
			INSERT INTO tedis (id, organization_id, name, slug, display_name) VALUES
				('tedi-2','org-1','research','research','Research'),
				('tedi-3','org-1','idle','idle','Idle Tedi'),
				('tedi-9','org-2','tedi-9','tedi-9',NULL);
			INSERT INTO external_agent_principals (
				id, organization_id, key, display_name, credential_binding_type,
				credential_binding_id, created_by_type, created_by_id, metadata, created_at, updated_at
			) VALUES ('ext-1','org-1','devin-local','Devin local','api_key','cred-1','user','u-1','{}','${PERIOD_START}','${PERIOD_START}'),
				('ext-2','org-1','codex-idle','Codex idle','api_key','cred-2','user','u-1','{}','${PERIOD_START}','${PERIOD_START}');
			INSERT INTO kernel_runtime_runs (
				id, organization_id, conversation_id, delegated_tedi_id, metadata, created_at, updated_at
			) VALUES
				('run-t1','org-1','conv-1','tedi-1','{}','2026-07-10T09:00:00.000Z','2026-07-10T09:00:00.000Z'),
				('run-t2','org-1','conv-2',NULL,'{"homeDelegation":{"workOrder":{"targetTediId":"tedi-2"}}}',
					'2026-07-20T09:00:00.000Z','2026-07-20T09:00:00.000Z'),
				('run-idle','org-1','conv-3','tedi-3','{}','2026-06-15T09:00:00.000Z','2026-06-15T09:00:00.000Z'),
				('run-org2','org-2','conv-9','tedi-9','{}','2026-07-10T09:00:00.000Z','2026-07-10T09:00:00.000Z');
			INSERT INTO tedi_call_costs (
				id, tedi_id, org_id, gateway_log_id, gateway_id, snapshot_at, model, session_type, source
			) VALUES ('cost-t1','tedi-1','org-1','log-1','gw','2026-07-11T10:00:00.000Z','gpt-5.6-terra','tedi','ai-gateway-log');
			INSERT INTO skill_runs (
				id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, started_at
			) VALUES ('skill-t2','org-1','skill-1','tedi-2','wf-1','production','completed','2026-07-12 09:00:00');
			INSERT INTO external_agent_attributions (
				id, organization_id, principal_id, session_id, target_type, target_id, role, metadata, occurred_at
			) VALUES ('attr-1','org-1','ext-1','sess-1','mcp_execution','exec-1','executor','{}','2026-07-15T12:00:00.000Z'),
				('attr-2','org-1','ext-2','sess-2','mcp_execution','exec-2','executor','{}','2026-08-05T12:00:00.000Z');
		`);
		const logs = openDatabase();
		logs.exec(renderLogsDbSchema("external_agent_attributions"));
		logs.exec(`INSERT INTO external_agent_attributions (
			id, organization_id, principal_id, session_id, target_type,
			target_id, role, metadata, occurred_at
		) VALUES ('attr-1','org-1','ext-1','sess-1','mcp_execution',
			'exec-1','executor','{}','2026-07-15T12:00:00.000Z'),
			('logs-only','org-1','ext-2','sess-2','mcp_execution',
			'logs-exec','executor','{}','${PERIOD_START}'),
			('logs-latest','org-1','ext-1','sess-1','mcp_execution',
			'logs-exec-latest','executor','{}','2026-07-17T12:00:00.000Z'),
			('logs-end','org-1','ext-1','sess-1','mcp_execution',
			'logs-exec-end','executor','{}','${PERIOD_END}'),
			('logs-outside','org-1','ext-3','sess-3','mcp_execution',
			'logs-exec-outside','executor','{}','${PERIOD_END}'),
			('other-org','org-2','ext-9','sess-9','mcp_execution',
			'other-exec','executor','{}','2026-07-16T12:00:00.000Z')`);
		const logsQueryPlans: unknown[] = [];
		configureLogStore(db, {
			LOGS_DB_1: createD1Facade(logs, {
				onPrepare(query) {
					logsQueryPlans.push(
						...logs
							.prepare(`EXPLAIN QUERY PLAN ${query}`)
							.all("org-1", "org-1", "org-1", PERIOD_START, PERIOD_END),
					);
				},
			}),
		});

		const agents = await listActiveBillingAgents(db, {
			organizationId: "org-1",
			periodStart: PERIOD_START,
			periodEnd: PERIOD_END,
		});
		expect(agents.map((agent) => agent.id)).toEqual([
			"ext-2",
			"ext-1",
			"tedi-2",
			"tedi-1",
		]);
		expect(agents.find((agent) => agent.id === "ext-1")).toMatchObject({
			kind: "external_agent",
			name: "Devin local",
			lastActivityAt: "2026-07-17T12:00:00.000Z",
		});
		expect(logsQueryPlans).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					detail: expect.stringMatching(
						/SEARCH receipt USING COVERING INDEX idx_external_agent_attribution_org_principal_occurred \(organization_id=\? AND principal_id>\?\)/,
					),
				}),
				expect.objectContaining({
					detail: expect.stringMatching(
						/SEARCH receipt USING COVERING INDEX idx_external_agent_attribution_org_principal_occurred \(organization_id=\? AND principal_id=\? AND occurred_at>\? AND occurred_at<\?\)/,
					),
				}),
			]),
		);
		expect(agents.find((agent) => agent.id === "tedi-2")).toMatchObject({
			kind: "tedi",
			name: "Research",
			lastActivityAt: "2026-07-20T09:00:00.000Z",
		});
	});

	it("charges nothing for an unpriced plan and applies volume pricing above its threshold", async () => {
		const { db, sqlite } = setup();
		const unpriced = await getPlanAgentPricing(db, "growth-v1");
		expect(activeAgentsAmountMicros(3, unpriced)).toBe(0);
		sqlite.exec(`UPDATE billing_plan_versions
			SET metadata='{"pricing":{"activeAgentMicros":15000000,"activeAgentVolume":{"aboveAgents":100,"micros":12000000}}}'
			WHERE id='growth-v1'`);
		const pricing = await getPlanAgentPricing(db, "growth-v1");
		expect(activeAgentsAmountMicros(3, pricing)).toBe(45_000_000);
		expect(activeAgentsAmountMicros(102, pricing)).toBe(1_524_000_000);
	});
});
