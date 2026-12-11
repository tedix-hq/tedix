import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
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

function setup(onPrepare?: (query: string) => void) {
	const sqlite = new DatabaseSync(":memory:");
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
	sqlite
		.prepare(
			`INSERT INTO organizations (id, name, slug, features) VALUES (?, ?, ?, '{"os":false}')`,
		)
		.run("org-1", "Org 1", "org-1");
	sqlite
		.prepare(
			`INSERT INTO tedis (id, organization_id, name, slug) VALUES (?, ?, ?, ?)`,
		)
		.run("tedi-1", "org-1", "tedi-1", "tedi-1");
	sqlite
		.prepare(
			`INSERT INTO billing_plan_versions (
				id, plan_key, version, status, name, currency, monthly_price_micros,
				annual_price_micros, max_tedis, max_cron_jobs_per_tedi,
				max_iterations_per_task, allow_overage, included_monthly_credits,
				credit_fx, metadata, effective_at, created_at
			) VALUES ('growth-v1','growth',1,'active','Growth','eur',
				200000000,2000000000,1,10,16,1,100,?,'{}','2026-01-01T00:00:00.000Z',?)`,
		)
		.run(PARITY_FX, now);
	sqlite
		.prepare(
			`INSERT INTO billing_accounts (
				organization_id, plan_version_id, status, billing_mode,
				stripe_environment, stripe_customer_id, overage_enabled,
				period_start, period_end, created_at, updated_at
			) VALUES ('org-1','growth-v1','active','stripe','live','cus_1',0,?,?,?,?)`,
		)
		.run(PERIOD_START, PERIOD_END, now, now);
	// 1M input or output tokens cost 1,000,000 USD micros: 1 token = 1 micro.
	sqlite
		.prepare(
			`INSERT INTO provider_model_rate_versions (
				id, provider, model_id, deployment_scope, effective_from,
				input_microusd_per_million, output_microusd_per_million,
				cache_read_microusd_per_million, cache_write_microusd_per_million,
				currency, evidence_uri, evidence_digest, verified_at, published_at,
				published_by, change_reason
			) VALUES ('rate-1','azure-openai','gpt-5.6-terra',?,'2026-01-01T00:00:00.000Z',
				1000000,1000000,100000,1000000,'USD','https://example.test/rates',
				'digest','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',
				'test','fixture')`,
		)
		.run(DEPLOYMENT_SCOPE);
	return {
		db: createDbClient(createD1Facade(sqlite, { onPrepare })),
		sqlite,
		now,
	};
}

function insertReservation(
	sqlite: DatabaseSync,
	input: {
		id: string;
		status?: "reserved" | "expired" | "settled";
		tediId?: string;
		credits?: number;
		now: string;
	},
) {
	sqlite
		.prepare(
			`INSERT INTO billing_usage_reservations (
				id, organization_id, plan_version_id, tedi_id, status, source,
				provider, model, estimated_input_tokens, estimated_output_tokens,
				estimated_charge_micros, credits, period_start, period_end,
				idempotency_key, expires_at, created_at, updated_at
			) VALUES (?, 'org-1', 'growth-v1', ?, ?, 'operator', 'azure-openai',
				'gpt-5.6-terra', 0, 0, 0, ?, ?, ?, ?, '2026-07-27T12:10:00.000Z', ?, ?)`,
		)
		.run(
			input.id,
			input.tediId ?? null,
			input.status ?? "reserved",
			input.credits ?? 0,
			PERIOD_START,
			PERIOD_END,
			`test:${input.id}`,
			input.now,
			input.now,
		);
}

/** Reserve one AI call through the real admission path. */
function reserve(
	db: ReturnType<typeof setup>["db"],
	input: {
		id: string;
		now: string;
		inputTokens?: number;
		outputTokens?: number;
		tediId?: string | null;
		userId?: string | null;
	},
) {
	return reserveBillingUsage(db, {
		id: input.id,
		organizationId: "org-1",
		tediId: input.tediId ?? null,
		userId: input.userId ?? null,
		source: "operator",
		provider: "azure-openai",
		model: "gpt-5.6-terra",
		deploymentScope: DEPLOYMENT_SCOPE,
		estimatedInputTokens: input.inputTokens ?? 10_000,
		estimatedOutputTokens: input.outputTokens ?? 0,
		idempotencyKey: `reserve:${input.id}`,
		expiresAt: "2026-07-27T12:10:00.000Z",
		now: input.now,
	});
}

/** Settle a reservation at an actual USD provider cost. */
function settle(
	db: ReturnType<typeof setup>["db"],
	input: { id: string; reservationId: string; costMicros: number; now: string },
) {
	return settleBillingUsage(db, {
		id: input.id,
		organizationId: "org-1",
		reservationId: input.reservationId,
		gatewayLogId: `gateway:${input.id}`,
		provider: "azure-openai",
		model: "gpt-5.6-terra",
		source: "operator",
		inputTokens: input.costMicros,
		outputTokens: 0,
		providerCostMicros: input.costMicros,
		usageQuality: "gateway_reported",
		providerCostQuality: "estimated",
		meteringReady: true,
		occurredAt: input.now,
		now: input.now,
	});
}

it("groups recorded credits by UTC day and kind within the tenant and the requested window", async () => {
	const { db, sqlite } = setup();
	try {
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
	} finally {
		sqlite.close();
	}
});

describe("organization credit pool", () => {
	it("records a wallet-settled model call once, without a D1 reservation", async () => {
		const { db, sqlite, now } = setup();
		const snapshot = await getCreditPoolSnapshot(db, {
			organizationId: "org-1",
			now,
		});
		const charge = {
			id: "charge-1",
			organizationId: "org-1",
			holdId: "hold-1",
			gatewayLogId: "gateway-1",
			provider: "azure-openai",
			model: "gpt",
			source: "operator" as const,
			inputTokens: 100,
			outputTokens: 20,
			providerCostMicros: 25_000,
			credits: 5,
			periodStart: snapshot!.periodStart,
			periodEnd: snapshot!.periodEnd,
			usageQuality: "gateway_reported" as const,
			providerCostQuality: "estimated" as const,
			meteringReady: true,
			occurredAt: now,
			now,
		};
		await recordWalletUsageCharge(db, charge);
		await recordWalletUsageCharge(db, { ...charge, id: "charge-retry" });
		expect(
			sqlite
				.prepare(
					"SELECT id, reservation_id, credits, json_extract(metadata, '$.walletHoldId') AS hold FROM billing_usage_charges",
				)
				.all(),
		).toEqual([
			{ id: "charge-1", reservation_id: null, credits: 5, hold: "hold-1" },
		]);
		// The wallet posts the credits; this row must not draw them a second time.
		expect(
			(await getCreditPoolSnapshot(db, { organizationId: "org-1", now }))!
				.availableCredits,
		).toBe(snapshot!.availableCredits);
	});

	it("posts a wallet flush once, even when the flush is retried", async () => {
		const { db, now } = setup();
		const before = await getCreditPoolSnapshot(db, {
			organizationId: "org-1",
			now,
		});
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
					periodStart: before!.periodStart,
					periodEnd: before!.periodEnd,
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
		const after = await getCreditPoolSnapshot(db, {
			organizationId: "org-1",
			now,
		});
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

	it("reserves ceil(cost in EUR x 2 / EUR 0.01) credits and settles on the actual cost", async () => {
		const { db, sqlite, now } = setup();
		// 10,000 input tokens = 10,000 USD micros = EUR 0.01 -> x2 = 2 credits.
		const decision = await reserve(db, { id: "r1", now });
		expect(decision).toMatchObject({
			allowed: true,
			reservation: { id: "r1", credits: 2 },
		});
		expect(
			(await getCreditPoolSnapshot(db, { organizationId: "org-1", now }))
				?.heldCredits,
		).toBe(2);
		// Actual cost 25,001 USD micros -> ceil(50,002 / 10,000) = 6 credits.
		await settle(db, {
			id: "c1",
			reservationId: "r1",
			costMicros: 25_001,
			now,
		});
		const snapshot = await getCreditPoolSnapshot(db, {
			organizationId: "org-1",
			now,
		});
		expect(snapshot).toMatchObject({
			includedCredits: 100,
			usedCredits: 6,
			includedUsedCredits: 6,
			heldCredits: 0,
			breakdown: { ai: 6, toolRuns: 0, services: 0 },
			availableCredits: 94,
		});
		expect(
			sqlite
				.prepare("SELECT credits FROM billing_usage_charges WHERE id='c1'")
				.get(),
		).toEqual({ credits: 6 });
		// A replayed settlement draws nothing twice.
		await settle(db, {
			id: "c1",
			reservationId: "r1",
			costMicros: 25_001,
			now,
		});
		expect(
			(await getCreditPoolSnapshot(db, { organizationId: "org-1", now }))
				?.usedCredits,
		).toBe(6);
		sqlite.close();
	});

	it("refuses with monthly_credit_limit_reached when included credits are spent", async () => {
		const { db, sqlite, now } = setup();
		// 50,000 tokens -> 10 credits each; 100 included credits allow ten holds.
		for (let index = 0; index < 10; index++) {
			expect(
				await reserve(db, { id: `r${index}`, now, inputTokens: 50_000 }),
			).toMatchObject({ allowed: true });
		}
		expect(
			await reserve(db, { id: "r-over", now, inputTokens: 50_000 }),
		).toMatchObject({ allowed: false, code: "monthly_credit_limit_reached" });
		sqlite.close();
	});

	it("spends included credits first, then the soonest-expiring top-up, then pay-as-you-go", async () => {
		const { db, sqlite, now } = setup();
		await grantTopUpCredits(db, {
			id: "late",
			organizationId: "org-1",
			credits: 30,
			sourceType: "operator_grant",
			idempotencyKey: "late",
			expiresAt: "2027-07-01T00:00:00.000Z",
			now,
		});
		await grantTopUpCredits(db, {
			id: "early",
			organizationId: "org-1",
			credits: 20,
			sourceType: "operator_grant",
			idempotencyKey: "early",
			expiresAt: "2027-01-01T00:00:00.000Z",
			now,
		});
		await setPayAsYouGo(db, {
			organizationId: "org-1",
			enabled: true,
			monthlyCapMicros: 1_000_000,
			now,
		});
		expect(
			(await getCreditPoolSnapshot(db, { organizationId: "org-1", now }))
				?.availableCredits,
		).toBe(100 + 50 + 100);
		// 140 credits: 100 included, 20 early top-up, 20 of the late top-up.
		insertReservation(sqlite, { id: "r1", credits: 0, now });
		await settle(db, {
			id: "c1",
			reservationId: "r1",
			costMicros: 700_000,
			now,
		});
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
		await settle(db, {
			id: "c2",
			reservationId: "r2",
			costMicros: 100_000,
			now,
		});
		const snapshot = await getCreditPoolSnapshot(db, {
			organizationId: "org-1",
			now,
		});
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
		sqlite.close();
	});

	it("raises the 80% and 100% notices once per period", async () => {
		const { db, sqlite, now } = setup();
		insertReservation(sqlite, { id: "r1", now });
		await settle(db, {
			id: "c1",
			reservationId: "r1",
			costMicros: 400_000,
			now,
		});
		expect(
			await listCreditNotices(db, {
				organizationId: "org-1",
				periodStart: PERIOD_START,
			}),
		).toEqual([{ threshold: 80, reachedAt: now }]);
		insertReservation(sqlite, { id: "r2", now });
		await settle(db, {
			id: "c2",
			reservationId: "r2",
			costMicros: 100_000,
			now,
		});
		insertReservation(sqlite, { id: "r3", now });
		await settle(db, {
			id: "c3",
			reservationId: "r3",
			costMicros: 5_000,
			now: "2026-07-28T00:00:00.000Z",
		});
		expect(
			await listCreditNotices(db, {
				organizationId: "org-1",
				periodStart: PERIOD_START,
			}),
		).toEqual([
			{ threshold: 80, reachedAt: now },
			{ threshold: 100, reachedAt: now },
		]);
		sqlite.close();
	});

	it("enforces tedi and member monthly caps and reports their use", async () => {
		const { db, sqlite, now } = setup();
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
		expect(
			await admitCodeRun(db, {
				organizationId: "org-1",
				executionId: "run-1",
				userId: "user-1",
				credits: 1,
				now,
			}),
		).toMatchObject({ allowed: true, replayed: false });
		expect(
			await admitCodeRun(db, {
				organizationId: "org-1",
				executionId: "run-1",
				userId: "user-1",
				credits: 1,
				now,
			}),
		).toMatchObject({ allowed: true, replayed: true });
		await admitCodeRun(db, {
			organizationId: "org-1",
			executionId: "run-2",
			userId: "user-1",
			credits: 1,
			now,
		});
		expect(
			await admitCodeRun(db, {
				organizationId: "org-1",
				executionId: "run-3",
				userId: "user-1",
				credits: 1,
				now,
			}),
		).toEqual({ allowed: false, code: "member_monthly_credit_cap_reached" });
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
				monthlyCapCredits: 2,
				usesDefaultCap: false,
				topUpCredits: 0,
			},
		]);
		expect(
			(await getCreditPoolSnapshot(db, { organizationId: "org-1", now }))
				?.breakdown,
		).toEqual({ ai: 0, toolRuns: 2, services: 0 });
		sqlite.close();
	});

	it("applies the member cap to AI calls a member starts, and only org and tedi limits without one", async () => {
		const { db, sqlite, now } = setup();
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
		await settle(db, {
			id: "mc1",
			reservationId: "m1",
			costMicros: 10_000,
			now,
		});
		await settle(db, {
			id: "sc1",
			reservationId: "s1",
			costMicros: 10_000,
			now,
		});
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
		sqlite.close();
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
		expect(
			(await getCreditPoolSnapshot(db, { organizationId: "org-1", now }))
				?.includedCredits,
		).toBe(1_000_000);
		expect(
			sqlite
				.prepare("SELECT action, resource_id AS resourceId FROM audit_events")
				.all(),
		).toEqual([
			{ action: "billing.included_credits_set", resourceId: "org-1" },
		]);
		sqlite.close();
	});

	it("refuses pricing when no governed rate resolves", async () => {
		const { db, sqlite, now } = setup();
		const decision = await reserveBillingUsage(db, {
			id: "unpriced",
			organizationId: "org-1",
			source: "operator",
			provider: "azure-openai",
			model: "unknown-model",
			deploymentScope: DEPLOYMENT_SCOPE,
			estimatedInputTokens: 1,
			estimatedOutputTokens: 1,
			idempotencyKey: "reserve:unpriced",
			expiresAt: "2026-07-27T12:10:00.000Z",
			now,
		});
		expect(decision).toMatchObject({
			allowed: false,
			code: "pricing_unavailable",
		});
		sqlite.close();
	});

	describe("Workers AI calls without a governed rate", () => {
		const WORKERS_AI_SCOPE = '["workers-ai","account-1"]';
		function publishWorkersAiRate(
			sqlite: DatabaseSync,
			input: {
				id: string;
				modelId: string;
				effectiveFrom: string;
				microUsdPerMillion: number;
			},
		) {
			sqlite
				.prepare(
					`INSERT INTO provider_model_rate_versions (
						id, provider, model_id, deployment_scope, effective_from,
						input_microusd_per_million, output_microusd_per_million,
						cache_read_microusd_per_million, cache_write_microusd_per_million,
						currency, evidence_uri, evidence_digest, verified_at, published_at,
						published_by, change_reason
					) VALUES (?, 'workers-ai', ?, ?, ?, ?, ?, ?, ?, 'USD',
						'https://example.test/rates', 'digest', '2026-01-01T00:00:00.000Z',
						'2026-01-01T00:00:00.000Z', 'test', 'fixture')`,
				)
				.run(
					input.id,
					input.modelId,
					WORKERS_AI_SCOPE,
					input.effectiveFrom,
					input.microUsdPerMillion,
					input.microUsdPerMillion,
					input.microUsdPerMillion,
					input.microUsdPerMillion,
				);
		}
		function reserveWorkersAi(
			db: ReturnType<typeof setup>["db"],
			input: { id: string; model: string; now: string },
		) {
			return reserveBillingUsage(db, {
				id: input.id,
				organizationId: "org-1",
				source: "operator",
				provider: "workers-ai",
				model: input.model,
				deploymentScope: WORKERS_AI_SCOPE,
				estimatedInputTokens: 10_000,
				estimatedOutputTokens: 0,
				idempotencyKey: `reserve:${input.id}`,
				expiresAt: new Date(Date.parse(input.now) + 600_000).toISOString(),
				now: input.now,
			});
		}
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

		// clef-flash has no rate and the Gateway reports 0 tokens for it: a
		// token rate cannot price it, but the Gateway-reported cost settles it.
		it("admits a model with no rate on a small hold instead of refusing it", async () => {
			const { db, sqlite, now } = setup();
			const decision = await reserveWorkersAi(db, {
				id: "clef-flash",
				model: "@cf/cloudflare/clef-flash",
				now,
			});
			expect(decision).toMatchObject({
				allowed: true,
				reservation: { credits: UNPRICED_WORKERS_AI_HOLD_CREDITS },
			});
			sqlite.close();
		});

		// A rate published for a future date does not apply yet: until then the
		// call is held like an unpriced one, afterwards the rate prices it.
		it("holds a model whose rate takes effect later, then prices it once it applies", async () => {
			const { db, sqlite, now } = setup();
			publishWorkersAiRate(sqlite, {
				id: "llama-future",
				modelId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
				effectiveFrom: "2026-07-28T00:00:00.000Z",
				microUsdPerMillion: 10_000_000,
			});
			expect(
				await reserveWorkersAi(db, {
					id: "llama-before",
					model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
					now,
				}),
			).toMatchObject({
				allowed: true,
				reservation: { credits: UNPRICED_WORKERS_AI_HOLD_CREDITS },
			});
			// 10,000 tokens x 10 USD micros = 100,000 USD micros = EUR 0.10 -> x2 = 20.
			expect(
				await reserveWorkersAi(db, {
					id: "llama-after",
					model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
					now: "2026-07-28T12:00:00.000Z",
				}),
			).toMatchObject({ allowed: true, reservation: { credits: 20 } });
			sqlite.close();
		});

		it("still refuses another provider's model that has no rate", async () => {
			const { db, sqlite, now } = setup();
			expect(
				await estimateAiCredits(db, {
					creditFx: PARITY_FX,
					provider: "azure-openai",
					model: "unknown-model",
					deploymentScope: DEPLOYMENT_SCOPE,
					estimatedInputTokens: 10_000,
					estimatedOutputTokens: 0,
					now,
				}),
			).toBeNull();
			sqlite.close();
		});

		// Auto Router admission happens before it picks a model, so the hold
		// covers the dearest model the admitted routing allows.
		it("prices the Auto Router at its most expensive allowed model", async () => {
			const { db, sqlite, now } = setup();
			publishWorkersAiRate(sqlite, {
				id: "kimi",
				modelId: "@cf/moonshotai/kimi-k2.7-code",
				effectiveFrom: "2026-01-01T00:00:00.000Z",
				microUsdPerMillion: 4_000_000,
			});
			publishWorkersAiRate(sqlite, {
				id: "llama-small",
				modelId: "@cf/meta/llama-3.1-8b-instruct-fast",
				effectiveFrom: "2026-01-01T00:00:00.000Z",
				microUsdPerMillion: 500_000,
			});
			const estimate = (allowedModels: string[]) =>
				estimateAiCredits(db, {
					creditFx: PARITY_FX,
					provider: "workers-ai",
					model: "cloudflare/auto",
					execution: autoExecution(allowedModels),
					estimatedInputTokens: 10_000,
					estimatedOutputTokens: 0,
					now,
				});
			// kimi: 40,000 USD micros = EUR 0.04 -> 8 credits; llama: 1 credit.
			expect(await estimate(["@cf/moonshotai/kimi-k2.7-code"])).toBe(8);
			expect(
				await estimate([
					"@cf/meta/llama-3.1-8b-instruct-fast",
					"@cf/moonshotai/kimi-k2.7-code",
				]),
			).toBe(8);
			// An allowed model with no rate counts at the unpriced hold.
			expect(
				await estimate([
					"@cf/meta/llama-3.1-8b-instruct-fast",
					"@cf/cloudflare/clef-flash",
				]),
			).toBe(UNPRICED_WORKERS_AI_HOLD_CREDITS);
			// No routing evidence: still admitted on the unpriced hold.
			expect(
				await estimateAiCredits(db, {
					creditFx: PARITY_FX,
					provider: "workers-ai",
					model: "cloudflare/auto",
					estimatedInputTokens: 10_000,
					estimatedOutputTokens: 0,
					now,
				}),
			).toBe(UNPRICED_WORKERS_AI_HOLD_CREDITS);
			sqlite.close();
		});
	});

	it("lists active top-up packs smallest first", async () => {
		const { db, sqlite, now } = setup();
		for (const [credits, version] of [
			[5000, 1],
			[1000, 1],
			[1000, 2],
		] as const)
			sqlite
				.prepare(
					`INSERT INTO billing_top_up_pack_versions (
						id, pack_key, version, status, name, currency, price_micros,
						credits, valid_months, stripe_environment, stripe_lookup_key,
						effective_at, created_at
					) VALUES (?, ?, ?, 'active', ?, 'eur', ?, ?, 12, 'live', ?, ?, ?)`,
				)
				.run(
					`pack-${credits}-${version}`,
					`credits-${credits}`,
					version,
					`${credits} credits`,
					credits * 10_000,
					credits,
					`tedix_credits_${credits}_eur_v${version}`,
					"2026-01-01T00:00:00.000Z",
					"2026-01-01T00:00:00.000Z",
				);
		expect(
			(await listActiveTopUpPacks(db, { stripeEnvironment: "live", now })).map(
				(pack) => pack.id,
			),
		).toEqual(["pack-1000-2", "pack-5000-1"]);
		sqlite.close();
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
			id: "charge-reconcile",
			organizationId: "org-1",
			reservationId: "reservation-reconcile",
			gatewayLogId: "gateway-reconcile",
			provider: "azure-openai",
			model: "gpt-5.6-terra",
			source: "operator",
			inputTokens: 100,
			outputTokens: 10,
			providerCostMicros: 2_000,
			usageQuality: "gateway_reported",
			providerCostQuality: "estimated",
			meteringReady: true,
			occurredAt: now,
			metadata: { providerResource: "tedix-resource" },
			now,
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
					id: "charge-invalid-tokens",
					organizationId: "org-1",
					reservationId: "reservation-invalid-tokens",
					gatewayLogId: "gateway-invalid-tokens",
					provider: "workers-ai",
					model: "@cf/test",
					source: "operator",
					inputTokens,
					outputTokens,
					providerCostMicros: 0,
					usageQuality: "gateway_reported",
					providerCostQuality: "gateway_reported",
					meteringReady: true,
					occurredAt: now,
					now,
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
				id: "charge-unreserved",
				organizationId: "org-1",
				gatewayLogId: "gateway-unreserved",
				provider: "azure-openai",
				model: "gpt-5.6-terra",
				source: "system",
				inputTokens: 1,
				outputTokens: 1,
				providerCostMicros: 1,
				usageQuality: "gateway_reported",
				providerCostQuality: "estimated",
				meteringReady: true,
				occurredAt: now,
				now,
			}),
		).rejects.toThrow(
			"billingReservationId is required for customer usage settlement",
		);
	});

	it("records provider-specific units without enabling customer metering", async () => {
		const { db, now } = setup();
		const usage = await recordBillingProviderUsage(db, {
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
		});
		expect(usage).toMatchObject({
			quantity: 42,
			customerMeteringReady: false,
		});
		const duplicate = await recordBillingProviderUsage(db, {
			id: "provider-usage-duplicate",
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
		});
		expect(duplicate.id).toBe("provider-usage-1");
	});

	it("leases, retries, deduplicates, and orders Stripe webhook receipts", async () => {
		const { db, now } = setup();
		const lease = new Date(Date.now() + 60_000).toISOString();
		const first = await claimStripeWebhookEvent(db, {
			eventId: "evt-old",
			eventType: "customer.subscription.updated",
			entityKey: "sub-1",
			eventCreatedAt: 100,
			now,
			leaseExpiresAt: lease,
		});
		expect(first.claimed).toBe(true);
		const duplicate = await claimStripeWebhookEvent(db, {
			eventId: "evt-old",
			eventType: "customer.subscription.updated",
			entityKey: "sub-1",
			eventCreatedAt: 100,
			now,
			leaseExpiresAt: lease,
		});
		expect(duplicate.claimed).toBe(false);

		await markStripeWebhookEventFailed(db, {
			...first.event,
			error: "temporary Stripe read failure",
			now,
		});
		const retry = await claimStripeWebhookEvent(db, {
			eventId: "evt-old",
			eventType: "customer.subscription.updated",
			entityKey: "sub-1",
			eventCreatedAt: 100,
			now,
			leaseExpiresAt: lease,
		});
		expect(retry).toMatchObject({
			claimed: true,
			event: { attemptCount: 2, status: "processing" },
		});
		expect(
			await markStripeWebhookEventProcessed(db, {
				...first.event,
				outcome: "applied",
				now,
			}),
		).toBe(false);
		expect(
			await markStripeWebhookEventProcessed(db, {
				...retry.event,
				outcome: "applied",
				now,
			}),
		).toBe(true);

		const newer = await claimStripeWebhookEvent(db, {
			eventId: "evt-new",
			eventType: "customer.subscription.deleted",
			entityKey: "sub-1",
			eventCreatedAt: 200,
			now,
			leaseExpiresAt: lease,
		});
		await markStripeWebhookEventProcessed(db, {
			...newer.event,
			outcome: "applied",
			now,
		});
		expect(
			await hasNewerProcessedStripeWebhookEvent(db, {
				entityKey: "sub-1",
				eventCreatedAt: 100,
				eventId: "evt-old",
			}),
		).toBe(true);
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

	function outboxRow(sqlite: DatabaseSync) {
		return sqlite
			.prepare(
				"SELECT status, attempt_count AS attempts FROM billing_credit_meter_outbox WHERE id = 'outbox-1'",
			)
			.get() as { status: string; attempts: number };
	}

	it("keeps a row below the ceiling retryable as failed", async () => {
		const { db, sqlite, now } = setup();
		seedOutboxRow(sqlite, now, 3);
		const later = "2999-01-01T00:00:00.000Z";
		const claimed = await claimStripeMeterOutbox(db, {
			now,
			leaseExpiresAt: later,
			limit: 10,
		});
		expect(claimed).toHaveLength(1);
		await markStripeMeterOutboxFailed(db, {
			id: "outbox-1",
			error: "stripe 500",
			nextAttemptAt: now,
			now,
		});
		expect(outboxRow(sqlite)).toEqual({ status: "failed", attempts: 4 });
		// Still claimable on the next drain.
		const reclaimed = await claimStripeMeterOutbox(db, {
			now,
			leaseExpiresAt: later,
			limit: 10,
		});
		expect(reclaimed).toHaveLength(1);
	});

	it("never claims a row from the other Stripe environment", async () => {
		const { db, sqlite, now } = setup();
		seedOutboxRow(sqlite, now, 0, "test");
		const liveClaim = await claimStripeMeterOutbox(db, {
			now,
			leaseExpiresAt: "2999-01-01T00:00:00.000Z",
			limit: 10,
			stripeEnvironment: "live",
		});
		expect(liveClaim).toHaveLength(0);
		const testClaim = await claimStripeMeterOutbox(db, {
			now,
			leaseExpiresAt: "2999-01-01T00:00:00.000Z",
			limit: 10,
			stripeEnvironment: "test",
		});
		expect(testClaim).toHaveLength(1);
	});

	it("dead-letters a row at the attempt ceiling and never re-claims it", async () => {
		const { db, sqlite, now } = setup();
		seedOutboxRow(sqlite, now, STRIPE_METER_OUTBOX_MAX_ATTEMPTS - 1);
		const later = "2999-01-01T00:00:00.000Z";
		const claimed = await claimStripeMeterOutbox(db, {
			now,
			leaseExpiresAt: later,
			limit: 10,
		});
		expect(claimed).toHaveLength(1);
		await markStripeMeterOutboxFailed(db, {
			id: "outbox-1",
			error: "customer deleted",
			nextAttemptAt: now,
			now,
		});
		expect(outboxRow(sqlite)).toEqual({
			status: "dead",
			attempts: STRIPE_METER_OUTBOX_MAX_ATTEMPTS,
		});
		const reclaimed = await claimStripeMeterOutbox(db, {
			now,
			leaseExpiresAt: later,
			limit: 10,
		});
		expect(reclaimed).toHaveLength(0);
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
		expect(
			await getCreditPoolSnapshot(db, { organizationId: "org-1", now: at }),
		).toMatchObject({ heldCredits: 50, availableCredits: 50 });
		sqlite.close();
	});

	it("aggregates reservations once through the org/status/expiry index range", async () => {
		let query = "";
		const { db, sqlite, now } = setup((sql) => {
			query = sql;
		});
		await getCreditPoolSnapshot(db, { organizationId: "org-1", now });
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
			.map((row) => String(row.detail));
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
		sqlite.close();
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
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
			.map((row) => String(row.detail));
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
		sqlite.close();
	});

	it("caps a member at the org default, alerts at 80% and 100%, and reopens after an admin top-up", async () => {
		const { db, sqlite, now } = setup();
		try {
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

			// 8 of 10: admitted, and the 80% member notice is raised.
			expect(await run("run-1", 8)).toEqual({
				allowed: true,
				replayed: false,
				credits: 8,
			});
			expect(memberNotices()).toEqual([{ user_id: "member-1", threshold: 80 }]);

			// 10 of 10: admitted, the 100% notice is raised, and the next run stops.
			expect(await run("run-2", 2)).toEqual({
				allowed: true,
				replayed: false,
				credits: 2,
			});
			expect(memberNotices()).toEqual([
				{ user_id: "member-1", threshold: 80 },
				{ user_id: "member-1", threshold: 100 },
			]);
			expect(await run("run-3", 1)).toEqual({
				allowed: false,
				code: "member_monthly_credit_cap_reached",
			});

			// An admin top-up of 5 credits raises the member's effective cap to 15.
			const grant = await grantMemberCreditTopUp(db, {
				id: "top-up-1",
				organizationId: "org-1",
				periodStart: PERIOD_START,
				userId: "member-1",
				credits: 5,
				grantedBy: "admin-1",
				reason: "Ship the launch",
				idempotencyKey: "top-up:member-1:1",
				now,
			});
			expect(grant).toMatchObject({
				userId: "member-1",
				credits: 5,
				grantedBy: "admin-1",
			});
			// An idempotent replay grants nothing twice.
			const replay = await grantMemberCreditTopUp(db, {
				id: "top-up-2",
				organizationId: "org-1",
				periodStart: PERIOD_START,
				userId: "member-1",
				credits: 5,
				grantedBy: "admin-1",
				idempotencyKey: "top-up:member-1:1",
				now,
			});
			expect(replay.id).toBe("top-up-1");

			// The member can continue against the raised cap, then stops again.
			expect(await run("run-4", 5)).toEqual({
				allowed: true,
				replayed: false,
				credits: 5,
			});
			expect(await run("run-5", 1)).toEqual({
				allowed: false,
				code: "member_monthly_credit_cap_reached",
			});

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
		} finally {
			sqlite.close();
		}
	});
});

describe("active billing agents", () => {
	function kernelRun(
		sqlite: DatabaseSync,
		input: {
			id: string;
			org?: string;
			tediId?: string;
			targetTediId?: string;
			createdAt: string;
		},
	) {
		const metadata = input.targetTediId
			? JSON.stringify({
					homeDelegation: {
						workOrder: { targetTediId: input.targetTediId },
					},
				})
			: "{}";
		sqlite
			.prepare(
				`INSERT INTO kernel_runtime_runs (
					id, organization_id, conversation_id, delegated_tedi_id,
					metadata, created_at, updated_at
				) VALUES (?, ?, 'conv-' || ?, ?, ?, ?, ?)`,
			)
			.run(
				input.id,
				input.org ?? "org-1",
				input.id,
				input.tediId ?? null,
				metadata,
				input.createdAt,
				input.createdAt,
			);
	}

	it("counts a tedi or registered external agent with activity in the period", async () => {
		const { db, sqlite } = setup();
		sqlite
			.prepare(
				`INSERT INTO tedis (id, organization_id, name, slug, display_name)
				 VALUES ('tedi-2','org-1','research','research','Research'),('tedi-3','org-1','idle','idle','Idle Tedi')`,
			)
			.run();
		sqlite
			.prepare(
				`INSERT INTO external_agent_principals (
					id, organization_id, key, display_name, credential_binding_type,
					credential_binding_id, created_by_type, created_by_id,
					metadata, created_at, updated_at
				) VALUES ('ext-1','org-1','devin-local','Devin local','api_key',
					'cred-1','user','u-1','{}','2026-06-01T00:00:00.000Z',
					'2026-06-01T00:00:00.000Z'),
				('ext-2','org-1','codex-idle','Codex idle','api_key','cred-2','user',
					'u-1','{}','2026-06-01T00:00:00.000Z','2026-06-01T00:00:00.000Z')`,
			)
			.run();

		// tedi-1: a delegated run and a gateway call inside the period.
		kernelRun(sqlite, {
			id: "run-t1",
			tediId: "tedi-1",
			createdAt: "2026-07-10T09:00:00.000Z",
		});
		sqlite
			.prepare(
				`INSERT INTO tedi_call_costs (
					id, tedi_id, org_id, gateway_log_id, gateway_id, snapshot_at,
					model, session_type, source
				) VALUES ('cost-t1','tedi-1','org-1','log-1','gw','2026-07-11T10:00:00.000Z','gpt-5.6-terra','tedi','ai-gateway-log')`,
			)
			.run();
		// tedi-2: a home-delegation run (metadata target) plus a skill run whose
		// started_at is stored in the `YYYY-MM-DD HH:MM:SS` format.
		kernelRun(sqlite, {
			id: "run-t2",
			targetTediId: "tedi-2",
			createdAt: "2026-07-20T09:00:00.000Z",
		});
		sqlite
			.prepare(
				`INSERT INTO skill_runs (
					id, organization_id, skill_id, tedi_id, workflow_instance_id,
					runtime_environment, status, started_at
				) VALUES ('skill-t2','org-1','skill-1','tedi-2','wf-1','production',
					'completed','2026-07-12 09:00:00')`,
			)
			.run();
		// tedi-3: only activity before the period — idle.
		kernelRun(sqlite, {
			id: "run-idle",
			tediId: "tedi-3",
			createdAt: "2026-06-15T09:00:00.000Z",
		});
		// ext-1: a verified mcp_execution tool call in the period; ext-2 idle.
		sqlite
			.prepare(
				`INSERT INTO external_agent_attributions (
					id, organization_id, principal_id, session_id, target_type,
					target_id, role, work_item_id, metadata, occurred_at
				) VALUES ('attr-1','org-1','ext-1','sess-1','mcp_execution',
					'exec-1','executor',NULL,'{}','2026-07-15T12:00:00.000Z'),
				('attr-2','org-1','ext-2','sess-2','mcp_execution','exec-2','executor',
					NULL,'{}','2026-08-05T12:00:00.000Z')`,
			)
			.run();
		// Another organization's agent must not leak into org-1's count.
		sqlite
			.prepare(
				`INSERT INTO organizations (id, name, slug) VALUES ('org-2','Org 2','org-2')`,
			)
			.run();
		sqlite
			.prepare(
				`INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-9','org-2','tedi-9','tedi-9')`,
			)
			.run();
		kernelRun(sqlite, {
			id: "run-org2",
			org: "org-2",
			tediId: "tedi-9",
			createdAt: "2026-07-10T09:00:00.000Z",
		});

		const logs = new DatabaseSync(":memory:");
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
		expect(agents).toHaveLength(4);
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
		sqlite.close();
	});

	it("charges nothing for an unpriced plan and applies volume pricing above its threshold", async () => {
		const { db, sqlite } = setup();
		expect(await getPlanAgentPricing(db, "growth-v1")).toEqual({
			activeAgentMicros: 0,
			activeAgentVolume: null,
		});
		sqlite
			.prepare(
				`UPDATE billing_plan_versions
				 SET metadata='{"pricing":{"activeAgentMicros":15000000,"activeAgentVolume":{"aboveAgents":100,"micros":12000000}}}'
				 WHERE id='growth-v1'`,
			)
			.run();
		const pricing = await getPlanAgentPricing(db, "growth-v1");
		expect(activeAgentsAmountMicros(3, pricing)).toBe(45_000_000);
		expect(activeAgentsAmountMicros(102, pricing)).toBe(1_524_000_000);
		sqlite.close();
	});
});
