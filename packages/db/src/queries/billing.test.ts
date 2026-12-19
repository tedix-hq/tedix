import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { renderLogsDbSchema } from "../../scripts/logs-db-schema";
import { configureLogStore, createDbClient } from "../client";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { skillRuns } from "../schema/cognitive";
import {
	externalAgentAttributions,
	externalAgentPrincipals,
} from "../schema/external-agent-identity";
import { tediCallCosts } from "../schema/tedi-usage";
import { tedis } from "../schema/tedis";
import { organizations } from "../schema/organizations";
import { auditEvents } from "../schema/audit-events";
import { providerModelRateVersions } from "../schema/provider-model-rates";
import {
	billingAccounts,
	billingPlanVersions,
	billingProviderReconciliations,
	stripeWebhookEvents,
} from "../schema/billing";
import {
	billingCreditCaps,
	billingCreditConsumptions,
	billingCreditMeterOutbox,
	billingCreditNotices,
	billingMemberCreditNotices,
	billingMemberCreditTopUps,
	billingCreditTopUps,
	billingTopUpPackVersions,
	billingCreditUsageTotals,
	billingUsageResetGrants,
} from "../schema/billing-credits";
import { billingServiceCreditReservations } from "../schema/billing-service-credits";
import {
	billingProviderUsage,
	billingUsageCharges,
	billingUsagePeriods,
	billingUsageQuarantines,
	billingUsageReservations,
} from "../schema/billing-usage";
import type { NewProviderExecutionAttemptRow } from "../schema/provider-executions";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { admitCodeRun } from "./billing/code-run-admission";
import {
	listCreditNotices,
	listCreditSubjectUsage,
	setCreditCaps,
} from "./billing/credit-limits";
import {
	resetCreditSubjectUsage,
	resetOrganizationCreditUsage,
} from "./billing/credit-usage-resets";
import {
	grantMemberCreditTopUp,
	listMemberCreditTopUps,
} from "./billing/member-credit-top-ups";
import {
	insertUsageResetGrant,
	listUsageResetGrants,
} from "./billing/usage-reset-grants";
import { getCreditPoolSnapshot } from "./billing/credit-pool";
import {
	grantTopUpCredits,
	listActiveTopUpPacks,
	setAccountCredits,
	setPayAsYouGo,
} from "./billing/credit-top-ups";
import { listDailyCreditUsage } from "./billing/dashboard";
import { recordBillingProviderReconciliation } from "./billing/health";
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

function setup(onPrepare?: (query: string) => void) {
	const sqlite = openDatabase();
	sqlite.exec("PRAGMA foreign_keys = ON");
	const schema = schemaDdl(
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
		billingUsageResetGrants,
		billingCreditMeterOutbox,
		stripeWebhookEvents,
		billingProviderReconciliations,
		kernelRuntimeRuns,
		tediCallCosts,
		externalAgentPrincipals,
	);
	const partialSchema = schemaDdl(
		{ foreignKeys: false },
		tedis,
		auditEvents,
		skillRuns,
		externalAgentAttributions,
	);
	sqlite.exec(schema + partialSchema);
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
			200000000,2000000000,1,10,16,1,100,'${PARITY_FX}','{}','2026-01-01T00:00:00.000Z','${NOW}');
		INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode,
			stripe_environment, stripe_customer_id, overage_enabled,
			period_start, period_end, created_at, updated_at
		) VALUES ('org-1','growth-v1','active','stripe','live','cus_1',0,
			'${PERIOD_START}','${PERIOD_END}','${NOW}','${NOW}');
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
		now: NOW,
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

type BillingDb = ReturnType<typeof setup>["db"];
type ReservationInput = Parameters<typeof reserveBillingUsage>[1];

function insertReservation(
	sqlite: DatabaseSync,
	id: string,
	credits = 0,
	status = "reserved",
) {
	const insert = sqlite.prepare(`INSERT INTO billing_usage_reservations (
		id, organization_id, plan_version_id, status, source, provider, model,
		estimated_input_tokens, estimated_output_tokens, estimated_charge_micros,
		credits, period_start, period_end, idempotency_key, expires_at, created_at, updated_at
	) VALUES (?, 'org-1', 'growth-v1', ?, 'operator', 'azure-openai', 'gpt-5.6-terra',
		0, 0, 0, ?, '${PERIOD_START}', '${PERIOD_END}', 'test:' || ?,
		'2026-07-27T12:10:00.000Z', '${NOW}', '${NOW}')`);
	insert.run(id, status, credits, id);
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
function spend(
	db: BillingDb,
	sqlite: DatabaseSync,
	id: string,
	cost: number,
	at = NOW,
) {
	insertReservation(sqlite, id);
	return settle(db, id, cost, at);
}

function addSecondOrganization(sqlite: DatabaseSync, withAccount = false) {
	sqlite.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-2','Org 2','org-2')",
	);
	if (withAccount)
		sqlite.exec(`INSERT INTO billing_accounts (organization_id, plan_version_id, status, period_start, period_end, created_at, updated_at)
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
	const { db, sqlite } = setup();
	addSecondOrganization(sqlite);
	sqlite.exec(`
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
		const { db, now } = setup();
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
		const { db, now } = setup();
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
		const { db, sqlite, now } = setup();
		await fundTopUpsAndPayg(db, [
			["late", 30, "2027-07-01T00:00:00.000Z"],
			["early", 20, "2027-01-01T00:00:00.000Z"],
		]);
		expect((await creditPool(db, now))?.availableCredits).toBe(100 + 50 + 100);
		await spend(db, sqlite, "first", 700_000);
		const topUps = sqlite.prepare(
			"SELECT id, consumed_credits AS used FROM billing_credit_top_ups ORDER BY id",
		);
		expect(topUps.all()).toEqual([
			{ id: "early", used: 20 },
			{ id: "late", used: 20 },
		]);

		await spend(db, sqlite, "second", 100_000);
		expect(await creditPool(db, now)).toMatchObject({
			includedUsedCredits: 100,
			topUpUsedCredits: 50,
			topUpCredits: 0,
			payAsYouGo: { spentMicros: 100_000, usedCredits: 10 },
			availableCredits: 90,
		});
		const metered = sqlite.prepare(
			"SELECT quantity FROM billing_credit_meter_outbox",
		);
		expect(metered.all()).toEqual([{ quantity: 10 }]);
	});

	it("resets an organization's included usage without refunding purchased credits", async () => {
		const { db, sqlite, now } = setup();
		await fundTopUpsAndPayg(db, [["pack", 50, "2027-07-01T00:00:00.000Z"]]);
		await spend(db, sqlite, "first", 800_000);
		await admitCodeRun(db, {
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
			sqlite
				.prepare(
					"SELECT subject_kind FROM billing_credit_usage_totals ORDER BY subject_kind",
				)
				.all(),
		).toEqual([{ subject_kind: "organization" }]);
		expect(await listCreditNotices(db, ORG_PERIOD)).toEqual([]);
		const audit = sqlite.prepare(
			"SELECT action, resource_id, actor_id FROM audit_events WHERE action = 'billing.credit_usage_reset'",
		);
		expect(audit.all()).toEqual([
			{
				action: "billing.credit_usage_reset",
				resource_id: "org-1",
				actor_id: "platform-admin-1",
			},
		]);
	});

	it("uses the oldest unexpired usage reset grant in the reset batch", async () => {
		const { db, sqlite, now } = setup();
		await spend(db, sqlite, "first", 800_000);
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
		const { db, sqlite, now } = setup();
		const nextDay = "2026-07-28T00:00:00.000Z";
		for (const [id, cost, at] of [
			["at-80", 400_000, now],
			["at-100", 100_000, now],
			["over", 5_000, nextDay],
		] as const) {
			await spend(db, sqlite, id, cost, at);
		}
		expect(await listCreditNotices(db, ORG_PERIOD)).toEqual([
			{ threshold: 80, reachedAt: now },
			{ threshold: 100, reachedAt: now },
		]);
	});

	it("audits a tedi cap reset without refunding organization credits", async () => {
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
		const audit = sqlite.prepare(
			"SELECT action, resource_id, actor_id FROM audit_events",
		);
		expect(audit.all()).toEqual([
			{
				action: "billing.credit_usage_reset",
				resource_id: "tedi-1",
				actor_id: "owner-1",
			},
		]);
	});

	it("enforces tedi and member AI holds", async () => {
		const { db, now } = setup();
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
		const { db, sqlite, now } = setup();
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
		const audit = sqlite.prepare(
			"SELECT action, resource_id FROM audit_events",
		);
		expect(audit.all()).toEqual([
			{ action: "billing.included_credits_set", resource_id: "org-1" },
		]);
	});

	it("records who turned pay-as-you-go on or off", async () => {
		const { db, sqlite, now } = setup();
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
		const audit = sqlite.prepare(
			"SELECT actor_id, action, json_extract(metadata, '$.enabled') AS enabled FROM audit_events ORDER BY actor_id",
		);
		expect(audit.all()).toEqual([
			{ actor_id: "admin-1", action: "billing.pay_as_you_go_set", enabled: 1 },
			{ actor_id: "admin-2", action: "billing.pay_as_you_go_set", enabled: 0 },
		]);
	});

	it("sells only the newest active version of a top-up pack", async () => {
		const { db, sqlite, now } = setup();
		sqlite.exec(`INSERT INTO billing_top_up_pack_versions (
			id, pack_key, version, status, name, currency, price_micros, credits,
			valid_months, stripe_environment, stripe_lookup_key, effective_at, created_at
		) SELECT 'pack-' || v, 'credits-1000', v, 'active', 'Pack', 'eur', 1, 1000,
			12, 'live', 'price-' || v, '${now}', '${now}' FROM (SELECT 1 v UNION SELECT 2)`);
		const live = { stripeEnvironment: "live", now } as const;
		const packs = await listActiveTopUpPacks(db, live);
		expect(packs.map((pack) => pack.stripeLookupKey)).toEqual(["price-2"]);
	});

	it("reopens the default member cap with one audited credit grant", async () => {
		const { db, sqlite, now } = setup();
		const organization = { organizationId: "org-1", now };
		const memberPeriod = { ...ORG_PERIOD, userId: "member-1" };
		await setCreditCaps(db, {
			...organization,
			caps: [],
			defaultMemberCapCredits: 10,
			updatedBy: "admin-1",
		});
		const run = (executionId: string, credits: number) =>
			admitCodeRun(db, {
				...organization,
				executionId,
				userId: "member-1",
				credits,
			});
		const notices = sqlite.prepare(
			"SELECT threshold FROM billing_member_credit_notices WHERE user_id = 'member-1' ORDER BY threshold",
		);
		expect((await run("run-1", 8)).allowed).toBe(true);
		expect(await run("run-1", 8)).toMatchObject({
			allowed: true,
			replayed: true,
		});
		expect(notices.all()).toEqual([{ threshold: 80 }]);
		expect((await run("run-2", 2)).allowed).toBe(true);
		expect(notices.all()).toEqual([{ threshold: 80 }, { threshold: 100 }]);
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
		const audit = sqlite.prepare(
			"SELECT actor_id, resource_id FROM audit_events WHERE action='billing.member_credit_top_up'",
		);
		expect(audit.all()).toEqual([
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
});

describe("billing admission and settlement", () => {
	it("scopes Stripe customers by environment and refuses rebinding", async () => {
		const { db, now } = setup();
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
		const { db, sqlite, now } = setup();
		insertReservation(sqlite, "reservation-reconcile");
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
		const charge = sqlite.prepare(`SELECT provider_cost_quality AS quality,
			provider_reconciled_at AS reconciledAt FROM billing_usage_charges`);
		expect(charge.get()).toEqual({ quality: "estimated", reconciledAt: now });
	});

	it("rejects invalid token partitions before financial writes", async () => {
		const { db, sqlite, now } = setup();
		insertReservation(sqlite, "hold");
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
			sqlite.prepare("SELECT status FROM billing_usage_reservations").get(),
		).toEqual({ status: "reserved" });
		for (const table of [
			"billing_usage_periods",
			"billing_usage_charges",
			"billing_credit_consumptions",
			"billing_credit_meter_outbox",
		]) {
			expect(
				sqlite.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(),
			).toBeUndefined();
		}
	});

	it("refuses settlement without an admission reservation or with another organization's hold", async () => {
		const { db, sqlite, now } = setup();
		addSecondOrganization(sqlite, true);
		insertReservation(sqlite, "org-1-hold", 2);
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
		const charges = sqlite.prepare("SELECT id FROM billing_usage_charges");
		expect(charges.all()).toEqual([]);
		expect(await creditPool(db, now)).toMatchObject({
			usedCredits: 0,
			heldCredits: 2,
		});
	});

	it("deduplicates Stripe receipts and fences stale, expired, and rolled-back billing writes", async () => {
		const { db, now, sqlite } = setup();
		const account = (await getBillingEntitlement(db, "org-1"))!.account;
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
		const features = sqlite.prepare(
			"SELECT features, updated_at FROM organizations WHERE id='org-1'",
		);
		const afterCancellation = features.get();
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
		sqlite.exec(`CREATE TRIGGER reject_billing_projection BEFORE UPDATE ON billing_accounts
			BEGIN SELECT RAISE(ABORT, 'billing projection failed'); END`);
		await expect(
			applyStripeBillingWebhook(db, retry.event, update),
		).rejects.toThrow("billing projection failed");

		const receipt = sqlite.prepare(
			"SELECT status, outcome FROM stripe_webhook_events WHERE event_id = ?",
		);
		expect(receipt.get(retry.event.eventId)).toEqual({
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
		expect(features.get()).toEqual(afterCancellation);
	});
});

it.each([
	["failed", STRIPE_METER_OUTBOX_MAX_ATTEMPTS - 2, 1],
	["dead", STRIPE_METER_OUTBOX_MAX_ATTEMPTS - 1, 0],
] as const)(
	"isolates environments and handles a %s event",
	async (status, attempts, retryCount) => {
		const { db, sqlite, now } = setup();
		sqlite.exec(`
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
		const row = sqlite.prepare(
			"SELECT status, attempt_count FROM billing_credit_meter_outbox",
		);
		expect(row.get()).toEqual({ status, attempt_count: attempts + 1 });
		expect(await claimStripeMeterOutbox(db, claim)).toHaveLength(retryCount);
	},
);

it("activates a trial for the same period and fences stale activation", async () => {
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
	const account = async () =>
		(await getBillingEntitlement(db, "org-1"))?.account;
	expect(await account()).toMatchObject({
		status: "active",
		billingMode: "internal",
		entitlementVersion: 2,
		periodStart: PERIOD_START,
		periodEnd: PERIOD_END,
	});
	sqlite.exec("UPDATE billing_accounts SET status='suspended'");
	await activateProviderCustomerBilling(db, input);
	expect(await account()).toMatchObject({
		status: "suspended",
		entitlementVersion: 2,
	});
});

function queryPlan(sqlite: DatabaseSync, query: string) {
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
		const { db, sqlite } = setup();
		const second = Math.floor(Date.parse(at) / 1000) * 1000;
		const update = sqlite.prepare(`UPDATE billing_usage_reservations
			SET expires_at=?, period_start=?, period_end=? WHERE id=?`);
		for (const [id, offset, start = PERIOD_START, end = PERIOD_END] of [
			["expired", -1],
			["same-second", 500],
			["live", 1000],
			["settled", 1000],
			["prior-period", 1000, "2026-06-01T00:00:00.000Z"],
			["next-period", 1000, PERIOD_START, "2026-09-01T00:00:00.000Z"],
		] as const) {
			insertReservation(
				sqlite,
				id,
				25,
				id === "settled" ? "settled" : "reserved",
			);
			update.run(new Date(second + offset).toISOString(), start, end, id);
		}
		expect((await creditPool(db, at))?.heldCredits).toBe(25);
	});

	it("aggregates reservations once through the org/status/expiry index range", async () => {
		let query = "";
		const { db, sqlite, now } = setup((sql) => {
			query = sql;
		});
		await creditPool(db, now);
		const plan = queryPlan(sqlite, query);
		const searches = plan
			.split("\n")
			.filter((line) =>
				line.includes("USING INDEX idx_billing_reservation_org_status"),
			);
		expect(searches.length).toBeGreaterThan(0);
		for (const search of searches) {
			expect(search).toContain(
				"(organization_id=? AND status=? AND expires_at>?)",
			);
		}
		expect(plan).not.toMatch(/SCAN (?:held_ai\b|billing_usage_reservations\b)/);
	});

	it("expires at most 500 reservations per tick and converges without touching live or settled rows", async () => {
		let query = "";
		const { db, sqlite, now } = setup((sql) => {
			query = sql;
		});
		for (let index = 0; index < 503; index++)
			insertReservation(sqlite, `expired-${index}`);
		sqlite.exec(`UPDATE billing_usage_reservations SET expires_at='${now}'`);
		insertReservation(sqlite, "live");
		insertReservation(sqlite, "settled", 0, "settled");
		expect(await expireBillingReservations(db, now)).toBe(500);
		const plan = queryPlan(sqlite, query);
		expect(plan).toContain(
			"SEARCH billing_usage_reservations USING INDEX idx_billing_reservation_status_expiry (status=? AND expires_at<?)",
		);
		expect(plan).not.toContain("SCAN billing_usage_reservations");
		expect(await expireBillingReservations(db, now)).toBe(3);
		expect(await expireBillingReservations(db, now)).toBe(0);
		const remaining = sqlite.prepare(
			"SELECT id, status FROM billing_usage_reservations WHERE status!='expired' ORDER BY id",
		);
		expect(remaining.all()).toEqual([
			{ id: "live", status: "reserved" },
			{ id: "settled", status: "settled" },
		]);
	});
});

describe("active billing agents", () => {
	it("counts distinct agents with activity in the tenant and billing period", async () => {
		const { db, sqlite } = setup();
		addSecondOrganization(sqlite);
		sqlite.exec(`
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
				id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at
			) VALUES ('attr-1','org-1','ext-1','sess-1','mcp_execution','exec-1','executor','2026-07-15T12:00:00.000Z');
		`);
		const logs = openDatabase();
		logs.exec(renderLogsDbSchema("external_agent_attributions"));
		logs.exec(renderLogsDbSchema("log_partition"));
		logs.exec(`
			INSERT INTO log_partition VALUES ('current', 'active', '${PERIOD_START}', NULL, '${PERIOD_START}');
			WITH activity(id, org, principal, at) AS (VALUES
				('attr-1','org-1','ext-1','2026-07-15T12:00:00.000Z'),
				('logs-only','org-1','ext-2','${PERIOD_START}'),
				('logs-latest','org-1','ext-1','2026-07-17T12:00:00.000Z'),
				('logs-end','org-1','ext-1','${PERIOD_END}'),
				('other-org','org-2','ext-9','2026-07-16T12:00:00.000Z'))
			INSERT INTO external_agent_attributions (
				id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at
			) SELECT id, org, principal, 'session', 'mcp_execution', id, 'executor', at FROM activity;
		`);
		const plans: string[] = [];
		const sealed = openDatabase();
		sealed.exec(renderLogsDbSchema("log_partition"));
		sealed.exec(`INSERT INTO log_partition VALUES ('prior', 'sealed',
			'2026-05-01', '2026-06-30', '2026-06-30')`);
		configureLogStore(db, {
			// No receipts table: a read of this out-of-period partition would fail.
			LOGS_DB_2: createD1Facade(sealed),
			LOGS_DB_1: createD1Facade(logs, {
				onPrepare(query) {
					plans.push(queryPlan(logs, query));
				},
			}),
		});
		const agents = await listActiveBillingAgents(db, ORG_PERIOD);
		const ids = agents.map((agent) => agent.id);
		expect(ids).toEqual(["ext-2", "ext-1", "tedi-2", "tedi-1"]);
		expect(agents[1]?.lastActivityAt).toBe("2026-07-17T12:00:00.000Z");
		expect(agents[2]?.lastActivityAt).toBe("2026-07-20T09:00:00.000Z");
		const plan = plans.join("\n");
		const receiptIndex =
			"SEARCH receipt USING COVERING INDEX idx_external_agent_attribution_org_principal_occurred";
		for (const search of [
			"idx_external_agent_attribution_org_occurred (organization_id=? AND occurred_at>? AND occurred_at<?)",
			`${receiptIndex} (organization_id=? AND principal_id>?)`,
			`${receiptIndex} (organization_id=? AND principal_id=? AND occurred_at>? AND occurred_at<?)`,
		])
			expect(plan).toContain(search);
	});

	it("charges nothing for an unpriced plan and applies volume pricing above its threshold", async () => {
		const { db, sqlite } = setup();
		const unpriced = await getPlanAgentPricing(db, "growth-v1");
		expect(activeAgentsAmountMicros(3, unpriced)).toBe(0);
		sqlite.exec(`UPDATE billing_plan_versions
			SET metadata='{"pricing":{"activeAgentMicros":15000000,"activeAgentVolume":{"aboveAgents":100,"micros":12000000}}}'
			WHERE id='growth-v1'`);
		const pricing = await getPlanAgentPricing(db, "growth-v1");
		// 100 agents at the base price, then 2 at the volume price.
		expect(activeAgentsAmountMicros(102, pricing)).toBe(1_524_000_000);
	});
});
