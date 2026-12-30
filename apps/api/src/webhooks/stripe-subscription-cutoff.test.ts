/**
 * A scheduled cancellation ends paid access at its cutoff even when Stripe's
 * deletion event is late, a downgrade ends the pay-as-you-go opt-in, and the
 * AI limit chosen at checkout starts with the subscription. All run through the real billing router and webhook handler on Postgres; Stripe
 * reads are answered from fixtures and every other request throws.
 */

import { createRouterClient } from "@orpc/server";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	correctBillingAccountPeriod,
	rollBillingPeriods,
} from "@tedix/db/queries/billing/billing-periods";
import { recordLegacyCodeRunCharge } from "@tedix/db/test/legacy-code-run-charge";
import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import { setPayAsYouGo } from "@tedix/db/queries/billing/credit-top-ups";
import {
	assignInternalPlan,
	endDueInternalPlans,
	endInternalPlan,
} from "@tedix/db/queries/billing/internal-plan";
import { reserveBillingUsage } from "@tedix/db/queries/billing/reservations";
import { settleBillingUsage } from "@tedix/db/queries/billing/settlement";
import { createOrganization } from "@tedix/db/queries/organizations/records";
import {
	getRuntimeEntitlement,
	runtimeEntitlementIsActive,
} from "@tedix/db/queries/runtime-entitlements";
import { billingPlanVersions } from "@tedix/db/schema-pg/tables/billing";
import { DEFAULT_ORGANIZATION_FEATURES_BY_PLAN } from "@tedix/db/schema/organizations";
import { Hono } from "hono";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { getStripe } from "../lib/stripe";
import type { BaseContext } from "../rpc/orpc";
import { billingContractRouter } from "../rpc/routers/billing";
import { handleStripeWebhook } from "./stripe";

const START = "2027-01-15T09:00:00.000Z";
const CUTOFF = "2027-02-15T09:00:00.000Z";
const NEXT = "2027-03-15T09:00:00.000Z";
const OK = { status: 200, body: { received: true } };
const CATALOG = 9001;

const stripeObjects = new Map<string, unknown>();
/** The form fields of the last Checkout session created. */
let checkoutForm = new URLSearchParams();
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(START) });
	stripeObjects.clear();
	vi.stubGlobal(
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname === "/v1/checkout/sessions")
				checkoutForm = new URLSearchParams(String(init?.body));
			const object = stripeObjects.get(url.pathname.split("/").at(-1) ?? "");
			if (url.hostname !== "api.stripe.com" || !object)
				throw new Error(`Unexpected request to ${url.hostname}${url.pathname}`);
			return Response.json(object);
		},
	);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const at = (iso: string) => vi.setSystemTime(new Date(iso));
const now = () => new Date().toISOString();
const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

type Fixture = Awaited<ReturnType<typeof organization>>;

/** A Starter trial organization beside the plans the fixtures sell. */
async function organization(startupMetadata = {}) {
	const pg = await migratedCoreFixture();
	const plan = (
		planKey: "starter" | "solo" | "startup",
		includedMonthlyCredits: number,
		monthlyPriceMicros: number,
		metadata = {},
	) => ({
		id: `${planKey}-v1`,
		planKey,
		version: CATALOG,
		status: "active" as const,
		name: planKey,
		currency: "eur",
		monthlyPriceMicros,
		includedMonthlyCredits,
		creditFx: {
			microUsdPerEur: 1_000_000,
			source: "https://example.test/fx",
			asOf: "2026-12-01",
		},
		maxTedis: 3,
		maxCronJobsPerTedi: 3,
		maxIterationsPerTask: 8,
		allowOverage: planKey !== "starter",
		metadata: { stripeCatalogVersion: CATALOG, ...metadata },
		effectiveAt: "2026-01-01T00:00:00.000Z",
		createdAt: "2026-01-01T00:00:00.000Z",
	});
	await pg.db
		.insert(billingPlanVersions)
		.values([
			plan("starter", 10, 0),
			plan("solo", 50, 20_000_000),
			plan("startup", 100, 100_000_000, startupMetadata),
		]);
	const org = await createOrganization(
		pg.db,
		{
			name: "Synthetic",
			slug: "synthetic",
			features: DEFAULT_ORGANIZATION_FEATURES_BY_PLAN.starter,
		},
		{
			settlementMode: "managed",
			creator: {
				userId: "owner",
				descopeUserId: "owner",
				email: "owner@example.test",
				name: "Synthetic Owner",
			},
		},
	);
	const env = {
		ENVIRONMENT: "test",
		OS_URL: "https://os.example.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: pg.url,
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		TEDIX_STRIPE_MODE: "test",
		STRIPE_TEST_SECRET_KEY: "sk_test_synthetic",
		STRIPE_TEST_WEBHOOK_SECRET: "whsec_synthetic",
		STRIPE_TEST_BILLING_PORTAL_CONFIGURATION_ID: "bpc_synthetic",
	} as unknown as CloudflareEnv;
	return { ...pg, env, orgId: org.id };
}

/** Store the subscription Stripe would answer with, and return it. */
function subscription(
	f: Fixture,
	input: {
		id?: string;
		start?: string;
		end?: string;
		plan?: string;
		interval?: "month" | "year";
		status?: string;
		cancelAtPeriodEnd?: boolean;
		cancelAt?: string;
		metadata?: Record<string, string>;
	} = {},
) {
	const object = {
		id: input.id ?? "sub_1",
		object: "subscription",
		customer: "cus_1",
		status: input.status ?? "active",
		cancel_at_period_end: input.cancelAtPeriodEnd ?? false,
		cancel_at: input.cancelAt ? seconds(input.cancelAt) : null,
		metadata: { organizationId: f.orgId, ...input.metadata },
		items: {
			object: "list",
			data: [
				{
					id: "si_plan",
					object: "subscription_item",
					current_period_start: seconds(input.start ?? START),
					current_period_end: seconds(input.end ?? CUTOFF),
					price: {
						id: "price_plan",
						lookup_key: `tedix_${input.plan ?? "startup"}_${input.interval ?? "month"}_v${CATALOG}`,
						recurring: { interval: input.interval ?? "month" },
					},
				},
			],
		},
	};
	stripeObjects.set(object.id, object);
	return object;
}

const invoice = (id: string, subscriptionId = "sub_1") => ({
	id,
	object: "invoice",
	customer: "cus_1",
	status: "paid",
	parent: { subscription_details: { subscription: subscriptionId } },
});

/** Deliver one signed event through the real webhook handler. */
async function deliver(
	f: Fixture,
	id: string,
	type: string,
	object: unknown,
	created = seconds(now()),
) {
	const stripe = await getStripe(f.env.STRIPE_TEST_SECRET_KEY!);
	const body = JSON.stringify({
		id,
		object: "event",
		type,
		created,
		data: { object },
	});
	const signature = stripe.webhooks.generateTestHeaderString({
		payload: body,
		secret: f.env.STRIPE_TEST_WEBHOOK_SECRET!,
		timestamp: seconds(now()),
	});
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	app.post("/webhook", (c) => handleStripeWebhook(c, "test"));
	const response = await withCoreStore(f.env, () =>
		app.request(
			"/webhook",
			{ method: "POST", headers: { "stripe-signature": signature }, body },
			f.env,
		),
	);
	return { status: response.status, body: await response.json() };
}
const updated = (f: Fixture, id: string, object: unknown, created?: number) =>
	deliver(f, id, "customer.subscription.updated", object, created);
const deleted = (f: Fixture, id: string, object: unknown, created?: number) =>
	deliver(f, id, "customer.subscription.deleted", object, created);

/** The organization owner's own calls through the billing router. */
const owner = (f: Fixture, userRole = "owner") =>
	createRouterClient(billingContractRouter, {
		context: {
			authType: "user",
			organizationId: f.orgId,
			userRole,
			db: f.db,
			env: f.env,
			headers: new Headers(),
			url: new URL("https://api.example.test/rpc/billing"),
			user: {
				sub: "owner",
				permissions: ["billing:manage", "billing:read"],
				roles: [],
			},
		} as unknown as BaseContext,
	});

let calls = 0;
const hold = (f: Fixture, credits: number) => {
	const id = `call-${++calls}`;
	return reserveBillingUsage(f.db, {
		id,
		organizationId: f.orgId,
		source: "operator",
		provider: "synthetic",
		model: "synthetic",
		estimatedInputTokens: 1,
		estimatedOutputTokens: 0,
		idempotencyKey: id,
		expiresAt: new Date(Date.now() + 600_000).toISOString(),
		credits,
		now: now(),
	});
};
async function spend(f: Fixture, credits: number) {
	const held = await hold(f, credits);
	if (!held.allowed) throw new Error(`refused: ${held.code}`);
	await settleBillingUsage(f.db, {
		id: `charge-${held.reservation.id}`,
		organizationId: f.orgId,
		reservationId: held.reservation.id,
		gatewayLogId: `log-${held.reservation.id}`,
		provider: "synthetic",
		model: "synthetic",
		source: "operator",
		inputTokens: 1,
		outputTokens: 0,
		providerCostMicros: credits * 5_000,
		usageQuality: "gateway_reported",
		providerCostQuality: "estimated",
		meteringReady: true,
		occurredAt: now(),
		now: now(),
		stripeEnvironment: "test",
	});
}

async function state(f: Fixture) {
	const rows = async (query: string) =>
		(await f.engine.query<Record<string, unknown>>(query)).rows;
	const [account] = await rows(
		"SELECT status, plan_version_id, stripe_subscription_id, period_start, period_end, overage_enabled, hard_spend_limit_micros, entitlement_version FROM billing_accounts",
	);
	const runtime = await getRuntimeEntitlement(f.db, f.orgId);
	return {
		account: account!,
		ledger: await rows(
			"SELECT period_start, credits, included_credits, payg_credits, payg_charge_micros FROM billing_credit_consumptions ORDER BY created_at, id",
		),
		// The webhook's store scope queues audit rows for delivery.
		audit: await rows(
			`SELECT * FROM (
				SELECT id, actor_type, metadata, timestamp, action FROM audit_events
				UNION ALL
				SELECT id, actor_type, metadata, timestamp, action FROM audit_delivery_outbox
			) events WHERE action = 'billing.pay_as_you_go_set' ORDER BY timestamp, id`,
		),
		pool: (await getCreditPoolSnapshot(f.db, {
			organizationId: f.orgId,
			now: now(),
		}))!,
		active: runtimeEntitlementIsActive(runtime!, Date.now()),
	};
}

/** The credit-consumption and model-hold paths both refuse an inactive period. */
async function expectNoNewWork(f: Fixture, code: string) {
	const before = (await state(f)).ledger;
	expect(await hold(f, 1)).toMatchObject({ allowed: false, code });
	expect(
		await recordLegacyCodeRunCharge(f.db, {
			organizationId: f.orgId,
			executionId: `run-${++calls}`,
			credits: 1,
			now: now(),
		} as Parameters<typeof recordLegacyCodeRunCharge>[1]),
	).toEqual({ allowed: false, code });
	const after = await state(f);
	expect(after.active).toBe(false);
	expect(after.ledger).toEqual(before);
	expect((await owner(f).getOverview({})).admission).toMatchObject({
		available: false,
		blockingReason: code,
	});
}

async function subscribed(startupMetadata = {}) {
	const f = await organization(startupMetadata);
	expect(
		await deliver(
			f,
			"evt_created",
			"customer.subscription.created",
			subscription(f),
		),
	).toEqual(OK);
	return f;
}

/** Subscribed, with 40 of 100 credits used and cancellation at period end. */
async function cancelling() {
	const f = await subscribed();
	await spend(f, 40);
	at("2027-02-05T09:00:00.000Z");
	expect(
		await updated(
			f,
			"evt_cancel",
			subscription(f, { cancelAtPeriodEnd: true }),
		),
	).toEqual(OK);
	return f;
}

describe("scheduled cancellation", () => {
	it("ends at the cutoff when the billing roll runs before a late deletion event", async () => {
		const f = await cancelling();
		at("2027-02-15T08:59:59.999Z");
		expect(await rollBillingPeriods(f.db, now())).toMatchObject({ renewed: 0 });
		expect((await state(f)).active).toBe(true);
		expect((await owner(f).getOverview({})).account).toMatchObject({
			status: "active",
			accessEndsAt: CUTOFF,
		});
		await spend(f, 5);
		const open = await state(f);
		expect(open.pool).toMatchObject({
			usedCredits: 45,
			remainingIncludedCredits: 55,
		});

		for (const time of [CUTOFF, "2027-02-15T09:15:00.000Z", NEXT]) {
			at(time);
			for (let run = 0; run < 2; run++)
				expect(await rollBillingPeriods(f.db, now())).toEqual({
					renewed: 0,
					suspendedTrials: 0,
				});
			const { account, ledger, pool } = await state(f);
			expect(account).toEqual(open.account);
			expect(account).toMatchObject({
				period_start: START,
				period_end: CUTOFF,
			});
			expect(ledger).toEqual(open.ledger);
			expect(pool.usedCredits).toBe(45);
			await expectNoNewWork(f, "billing_period_inactive");
		}

		const ended = subscription(f, {
			status: "canceled",
			cancelAtPeriodEnd: true,
		});
		// Stripe's event carries the cutoff; only its delivery is a month late.
		expect(await deleted(f, "evt_deleted", ended, seconds(CUTOFF))).toEqual(OK);
		expect((await state(f)).account).toMatchObject({
			status: "cancelled",
			plan_version_id: "starter-v1",
			period_start: START,
			period_end: CUTOFF,
		});
		await expectNoNewWork(f, "subscription_inactive");
	});

	it("ends at the cutoff when the deletion event arrives before the billing roll", async () => {
		const f = await cancelling();
		at(CUTOFF);
		const ended = subscription(f, { status: "canceled" });
		expect(await deleted(f, "evt_deleted", ended)).toEqual(OK);
		const { account, ledger } = await state(f);
		expect(await rollBillingPeriods(f.db, now())).toMatchObject({ renewed: 0 });
		// A final invoice and a repeated deletion do not bring the plan back.
		await deliver(f, "evt_final", "invoice.paid", invoice("in_final"));
		await deleted(f, "evt_deleted", ended);
		expect(await state(f)).toMatchObject({ account, ledger });
		await expectNoNewWork(f, "subscription_inactive");
	});

	it("gives no new free credits to a used trial that subscribes and cancels", async () => {
		const f = await organization();
		await spend(f, 8);
		expect((await state(f)).pool).toMatchObject({
			status: "trial",
			remainingIncludedCredits: 2,
		});
		at("2027-01-16T09:00:00.000Z");
		await deliver(
			f,
			"evt_created",
			"customer.subscription.created",
			subscription(f, { plan: "solo", start: now() }),
		);
		at("2027-01-16T09:02:00.000Z");
		const ended = subscription(f, { plan: "solo", status: "canceled" });
		expect(await deleted(f, "evt_deleted", ended)).toEqual(OK);
		await expectNoNewWork(f, "subscription_inactive");
		expect(await owner(f).getOverview({})).toMatchObject({
			account: { status: "cancelled" },
			credits: { includedCredits: 0, remainingIncludedCredits: 0 },
			admission: { unblockAction: "upgrade" },
		});
		expect((await getRuntimeEntitlement(f.db, f.orgId))!.limits).toMatchObject({
			includedMonthlyCredits: 0,
		});

		// Choosing a plan again gives that plan's credits.
		await deliver(
			f,
			"evt_again",
			"customer.subscription.created",
			subscription(f, { id: "sub_2", start: now() }),
		);
		expect((await state(f)).pool.remainingIncludedCredits).toBe(100);
	});

	it("refuses new work after the cutoff even inside an open period", async () => {
		const f = await cancelling();
		await correctBillingAccountPeriod(f.db, {
			organizationId: f.orgId,
			periodStart: START,
			periodEnd: NEXT,
			now: now(),
			reason: "Synthetic window past the cutoff",
		});
		at("2027-02-15T08:59:59.999Z");
		expect(await hold(f, 1)).toMatchObject({ allowed: true });
		at(CUTOFF);
		await expectNoNewWork(f, "billing_period_inactive");
		at(NEXT);
		expect(await rollBillingPeriods(f.db, now())).toMatchObject({ renewed: 0 });
	});

	it("honors a cancellation date inside the period", async () => {
		const f = await subscribed();
		const cancelAt = "2027-02-10T12:00:00.000Z";
		await updated(f, "evt_cancel", subscription(f, { cancelAt }));
		at("2027-02-10T11:59:59.999Z");
		expect(await hold(f, 1)).toMatchObject({ allowed: true });
		at(cancelAt);
		await expectNoNewWork(f, "billing_period_inactive");
	});

	it("keeps renewing the monthly windows of a cancelled year until the year ends", async () => {
		const f = await organization({ monetaryInference: true });
		// The account already uses monthly windows when the yearly price starts.
		await deliver(
			f,
			"evt_created",
			"customer.subscription.created",
			subscription(f),
		);
		const year = {
			interval: "year" as const,
			end: "2027-04-15T09:00:00.000Z",
			cancelAtPeriodEnd: true,
		};
		at("2027-02-05T09:00:00.000Z");
		expect(await updated(f, "evt_year", subscription(f, year))).toEqual(OK);
		for (const [end, renewed] of [
			[CUTOFF, 1],
			[NEXT, 1],
			[year.end, 0],
		] as const) {
			expect((await state(f)).account.period_end).toBe(end);
			at(end);
			expect(await rollBillingPeriods(f.db, now())).toMatchObject({ renewed });
			expect((await hold(f, 1)).allowed).toBe(renewed === 1);
		}
	});

	it("does not renew a cancellation stored before its cutoff was recorded", async () => {
		const f = await cancelling();
		await f.engine.exec(
			"UPDATE billing_accounts SET metadata = metadata - 'stripeCancelAt'",
		);
		at(CUTOFF);
		expect(await rollBillingPeriods(f.db, now())).toMatchObject({ renewed: 0 });
		await expectNoNewWork(f, "billing_period_inactive");
	});

	it("renews exactly once after the cancellation is withdrawn", async () => {
		const f = await cancelling();
		at("2027-02-06T09:00:00.000Z");
		await updated(f, "evt_resume", subscription(f));
		at("2027-02-15T09:00:02.000Z");
		expect(await rollBillingPeriods(f.db, now())).toMatchObject({ renewed: 1 });
		expect(await rollBillingPeriods(f.db, now())).toMatchObject({ renewed: 0 });
		await spend(f, 9);
		const renewed = await state(f);
		expect(renewed.pool).toMatchObject({
			periodStart: CUTOFF,
			periodEnd: NEXT,
			usedCredits: 9,
			remainingIncludedCredits: 91,
		});
		// The same event twice, then new events for the same paid invoice.
		subscription(f, { start: CUTOFF, end: NEXT });
		for (const id of ["evt_paid", "evt_paid", "evt_paid_b", "evt_paid_c"])
			expect(
				(await deliver(f, id, "invoice.paid", invoice("in_2"))).status,
			).toBe(200);
		const after = await state(f);
		expect(after.ledger).toEqual(renewed.ledger);
		expect(after.pool).toEqual(renewed.pool);
		expect(await rollBillingPeriods(f.db, now())).toMatchObject({ renewed: 0 });
	});
});

describe("a plan assigned until a date", () => {
	const operator = { id: "operator", type: "user" };

	it("gives way to a Stripe subscription started before its end", async () => {
		const f = await organization();
		const assignment = {
			organizationId: f.orgId,
			planKey: "solo" as const,
			idempotencyKey: "try-solo-1",
			reason: "Try Solo",
			endsAt: "2027-01-25T09:00:00.000Z",
		};
		await assignInternalPlan(f.db, assignment, operator, now());
		expect(await hold(f, 1)).toMatchObject({ allowed: true });

		at("2027-01-20T09:00:00.000Z");
		expect(
			await deliver(
				f,
				"evt_created",
				"customer.subscription.created",
				subscription(f),
			),
		).toEqual(OK);
		const paid = await state(f);
		const features = async () =>
			(await f.engine.query("SELECT features FROM organizations")).rows[0];
		const paidFeatures = await features();
		expect(paid.account).toMatchObject({
			status: "active",
			plan_version_id: "startup-v1",
			stripe_subscription_id: "sub_1",
		});

		at("2027-01-26T09:00:00.000Z");
		expect(await endDueInternalPlans(f.db, now())).toEqual({
			ended: 0,
			failures: [],
		});
		await expect(
			endInternalPlan(
				f.db,
				{
					organizationId: f.orgId,
					assignmentKey: assignment.idempotencyKey,
					reason: "Too late",
				},
				operator,
				now(),
			),
		).rejects.toThrow(/subscribed through Stripe/);
		// The old end date no longer stops spending either.
		expect(await state(f)).toMatchObject({
			account: paid.account,
			active: true,
		});
		expect(await features()).toEqual(paidFeatures);
	});

	it("runs from the platform's calls: stops at its end, or ends early", async () => {
		const f = await organization();
		const platform = (env: Partial<CloudflareEnv> = {}) =>
			createRouterClient(billingContractRouter, {
				context: {
					authType: "apikey",
					apiKey: { id: "operator-key", scopes: ["platform:admin"] },
					db: f.db,
					env: { ...f.env, ...env },
					headers: new Headers(),
					url: new URL("https://api.example.test/rpc/billing"),
				} as unknown as BaseContext,
			});
		const assignment = {
			organizationId: f.orgId,
			planKey: "solo" as const,
			idempotencyKey: "try-solo-1",
			reason: "Try Solo",
			endsAt: "2027-01-25T09:00:00Z",
		};
		await expect(
			platform().assignInternalPlan({ ...assignment, endsAt: START }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// Nothing would put the previous plan back without the managed tick.
		await expect(
			platform({
				TEDIX_BILLING_SETTLEMENT_MODE: "external",
			} as Partial<CloudflareEnv>).assignInternalPlan(assignment),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const trial = await state(f);
		expect(await platform().assignInternalPlan(assignment)).toMatchObject({
			alreadyAssigned: false,
			endsAt: "2027-01-25T09:00:00.000Z",
			active: true,
			features: { maxApps: 3 },
		});

		at("2027-01-25T09:00:00.000Z");
		await expectNoNewWork(f, "billing_period_inactive");

		at("2027-01-20T09:00:00.000Z");
		const end = {
			organizationId: f.orgId,
			assignmentKey: assignment.idempotencyKey,
			reason: "Finished trying",
		};
		expect(await platform().endInternalPlan(end)).toMatchObject({
			alreadyEnded: false,
			planKey: "starter",
			billingMode: "trial",
			active: true,
			features: { maxApps: 1 },
		});
		expect(await platform().endInternalPlan(end)).toMatchObject({
			alreadyEnded: true,
			planKey: "starter",
		});
		expect((await state(f)).account).toEqual({
			...trial.account,
			entitlement_version: Number(trial.account.entitlement_version) + 2,
		});
	});
});

describe("pay-as-you-go consent", () => {
	const optIn = (f: Fixture) =>
		owner(f).setPayAsYouGo({ enabled: true, monthlyCapMicros: 1_000_000 });
	const OFF = { overage_enabled: false, hard_spend_limit_micros: null };

	it("ends at the downgrade and needs a new opt-in after resubscribing", async () => {
		const f = await subscribed();
		await optIn(f);
		await spend(f, 110);
		const consented = await state(f);
		expect(consented.pool.payAsYouGo).toMatchObject({
			enabled: true,
			usedCredits: 10,
		});

		at(CUTOFF);
		const ended = subscription(f, { status: "canceled" });
		expect(await deleted(f, "evt_deleted", ended)).toEqual(OK);
		const downgraded = await state(f);
		expect(downgraded.account).toMatchObject(OFF);
		expect(downgraded.pool.payAsYouGo).toMatchObject({
			allowed: false,
			enabled: false,
			monthlyCapMicros: null,
		});
		expect(downgraded.ledger).toEqual(consented.ledger);
		// The opt-in stays on record beside the event that ended it.
		expect(downgraded.audit).toEqual([
			consented.audit[0],
			expect.objectContaining({
				actor_type: "system",
				metadata: expect.objectContaining({
					enabled: false,
					previousMonthlyCapMicros: 1_000_000,
				}),
			}),
		]);
		await expect(optIn(f)).rejects.toMatchObject({ code: "BAD_REQUEST" });

		at("2027-03-01T09:00:00.000Z");
		const again = { start: now(), end: "2027-04-01T09:00:00.000Z" };
		const second = subscription(f, { id: "sub_2", ...again });
		expect(
			await deliver(f, "evt_second", "customer.subscription.created", second),
		).toEqual(OK);
		await spend(f, 100);
		expect((await state(f)).account).toMatchObject({
			status: "active",
			stripe_subscription_id: "sub_2",
			...OFF,
		});
		expect(await hold(f, 1)).toMatchObject({
			allowed: false,
			code: "monthly_credit_limit_reached",
		});

		await expect(
			owner(f, "member").setPayAsYouGo({
				enabled: true,
				monthlyCapMicros: 1_000_000,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await optIn(f);
		await spend(f, 7);
		const fresh = await state(f);
		expect(fresh.pool.payAsYouGo).toMatchObject({
			enabled: true,
			usedCredits: 7,
			spentMicros: 70_000,
		});
		expect(fresh.audit).toHaveLength(3);

		// Nothing old or repeated may take the new opt-in away.
		at("2027-03-02T09:00:00.000Z");
		await deleted(f, "evt_deleted", ended);
		await deleted(f, "evt_deleted_again", ended);
		await updated(f, "evt_stale", second, seconds(START));
		await updated(f, "evt_old_subscription", ended);
		await deliver(f, "evt_paid", "invoice.paid", invoice("in_3", "sub_2"));
		await deliver(f, "evt_paid_b", "invoice.paid", invoice("in_3", "sub_2"));
		const kept = await state(f);
		expect(kept.pool).toEqual(fresh.pool);
		expect(kept.audit).toEqual(fresh.audit);
		expect(await hold(f, 1)).toMatchObject({ allowed: true });
	});

	it("ends on a change to a smaller paid plan and stays off when changing back", async () => {
		const f = await subscribed();
		await updated(f, "evt_solo", subscription(f, { plan: "solo" }));
		await optIn(f);
		at("2027-02-01T09:00:00.000Z");
		await updated(f, "evt_up", subscription(f));
		expect((await state(f)).pool.payAsYouGo.enabled).toBe(true);

		at("2027-02-02T09:00:00.000Z");
		await updated(f, "evt_down", subscription(f, { plan: "solo" }));
		expect((await state(f)).account).toMatchObject({
			plan_version_id: "solo-v1",
			...OFF,
		});
		at("2027-02-03T09:00:00.000Z");
		await updated(f, "evt_up_again", subscription(f));
		expect((await state(f)).account).toMatchObject({
			plan_version_id: "startup-v1",
			...OFF,
		});
		await optIn(f);
		// The earlier downgrade event is delivered again under its own id and late.
		await updated(f, "evt_down", subscription(f));
		await updated(
			f,
			"evt_down_late",
			subscription(f),
			seconds("2027-02-02T09:00:00.000Z"),
		);
		expect((await state(f)).pool.payAsYouGo.enabled).toBe(true);
	});

	it("does not revive an opt-in left stored by an earlier downgrade", async () => {
		const f = await subscribed();
		at(CUTOFF);
		await deleted(f, "evt_deleted", subscription(f, { status: "canceled" }));
		await f.engine.exec(
			"UPDATE billing_accounts SET overage_enabled = true, hard_spend_limit_micros = 1000000",
		);
		at("2027-03-01T09:00:00.000Z");
		await deliver(
			f,
			"evt_second",
			"customer.subscription.created",
			subscription(f, { id: "sub_2", start: now(), end: NEXT }),
		);
		expect((await state(f)).account).toMatchObject({
			stripe_subscription_id: "sub_2",
			...OFF,
		});
	});

	it("refuses an opt-in that lands after the plan stopped offering it", async () => {
		const f = await subscribed();
		at(CUTOFF);
		await deleted(f, "evt_deleted", subscription(f, { status: "canceled" }));
		// The router read the paid plan just before the downgrade was stored.
		expect(
			await setPayAsYouGo(f.db, {
				organizationId: f.orgId,
				enabled: true,
				monthlyCapMicros: 1_000_000,
				actor: { id: "owner", type: "user" },
				now: now(),
			}),
		).toBe(false);
		expect(await state(f)).toMatchObject({ account: OFF, audit: [] });
	});
});

describe("the AI limit chosen at checkout", () => {
	const CAP = 50_000_000;
	const pricing = {
		perOrganizationMicros: null,
		builderSeatMicros: 10_000_000,
		includedBuilderSeats: 0,
		maxBuilderSeats: null,
		activeAgentMicros: 15_000_000,
		activeAgentVolume: null,
		maxActiveAgents: null,
		freeRoles: ["approver", "viewer"],
	};

	/** A trial whose owner opened checkout for a plan without included credits. */
	async function checkedOut(
		payAsYouGoMonthlyCapMicros: number | null,
		before?: (f: Fixture) => Promise<unknown>,
	) {
		const f = await organization({ pricing });
		await f.engine.exec(
			"UPDATE billing_plan_versions SET included_monthly_credits = 0 WHERE plan_key = 'startup'",
		);
		await before?.(f);
		stripeObjects.set("prices", { object: "list", data: [{ id: "price_1" }] });
		stripeObjects.set("sessions", {
			id: "cs_1",
			url: "https://checkout.stripe.com/c/cs_1",
		});
		const untouched = await state(f);
		await owner(f).createCheckout({
			tier: "startup",
			payAsYouGoMonthlyCapMicros,
		});
		// What Stripe copies from the session onto the subscription.
		const metadata: Record<string, string> = {};
		for (const [field, value] of checkoutForm) {
			const key = /^subscription_data\[metadata\]\[(.+)\]$/.exec(field)?.[1];
			if (key) metadata[key] = value;
		}
		expect(metadata.organizationId).toBe(f.orgId);
		return { f, metadata, untouched };
	}
	const created = (f: Fixture, object: unknown, id = "evt_created") =>
		deliver(f, id, "customer.subscription.created", object);
	const session = (metadata: Record<string, string>) => ({
		id: "cs_1",
		object: "checkout.session",
		customer: "cus_1",
		subscription: "sub_1",
		metadata,
	});

	it("starts with the subscription, so the next AI call is admitted", async () => {
		const { f, metadata } = await checkedOut(CAP);
		expect(await created(f, subscription(f, { metadata }))).toEqual(OK);
		const paid = await state(f);
		expect(paid.account).toMatchObject({
			plan_version_id: "startup-v1",
			overage_enabled: true,
			hard_spend_limit_micros: CAP,
		});
		expect(paid.pool.includedCredits).toBe(0);
		expect(paid.audit).toEqual([
			expect.objectContaining({
				actor_type: "system",
				metadata: expect.objectContaining({
					enabled: true,
					monthlyCapMicros: CAP,
					reason: "chosen_at_checkout",
				}),
			}),
		]);
		expect((await owner(f).getOverview({})).admission.available).toBe(true);
		await spend(f, 7);
		expect((await state(f)).pool.payAsYouGo).toMatchObject({
			usedCredits: 7,
			spentMicros: 70_000,
		});
	});

	it("applies once, whatever the owner changes before later events", async () => {
		const { f, metadata } = await checkedOut(CAP);
		// The subscription exists before its first payment goes through.
		await created(f, subscription(f, { metadata, status: "incomplete" }));
		expect((await state(f)).account.overage_enabled).toBe(false);
		subscription(f, { metadata });
		await deliver(
			f,
			"evt_checkout",
			"checkout.session.completed",
			session(metadata),
		);
		expect((await state(f)).account.hard_spend_limit_micros).toBe(CAP);

		await owner(f).setPayAsYouGo({ enabled: false, monthlyCapMicros: null });
		await updated(f, "evt_updated", subscription(f, { metadata }));
		await deliver(f, "evt_paid", "invoice.paid", invoice("in_1"));
		await updated(
			f,
			"evt_due",
			subscription(f, { metadata, status: "unpaid" }),
		);
		await updated(f, "evt_recovered", subscription(f, { metadata }));
		expect((await state(f)).account).toMatchObject({
			status: "active",
			overage_enabled: false,
			hard_spend_limit_micros: null,
		});
	});

	it("stays off when the owner chose not to be charged for AI", async () => {
		const { f, metadata } = await checkedOut(null);
		await created(f, subscription(f, { metadata }));
		const paid = await state(f);
		expect(paid.account).toMatchObject({
			status: "active",
			overage_enabled: false,
			hard_spend_limit_micros: null,
		});
		expect(paid.audit).toEqual([]);
		expect(await hold(f, 1)).toMatchObject({ allowed: false });
	});

	it("changes nothing when the checkout is cancelled", async () => {
		const { f, metadata, untouched } = await checkedOut(CAP);
		expect(
			await deliver(f, "evt_expired", "checkout.session.expired", {
				...session(metadata),
				customer: null,
				subscription: null,
			}),
		).toEqual(OK);
		expect(await state(f)).toEqual(untouched);
	});

	it.each([
		{ existing: 100_000_000, kept: 100_000_000 },
		{ existing: 20_000_000, kept: CAP },
	])(
		"raises but never lowers a limit of $existing",
		async ({ existing, kept }) => {
			const { f, metadata } = await checkedOut(CAP, async (org) => {
				await assignInternalPlan(
					org.db,
					{
						organizationId: org.orgId,
						planKey: "solo",
						idempotencyKey: "try-solo-1",
						reason: "Try Solo",
					},
					{ id: "operator", type: "user" },
					now(),
				);
				// Assigning a plan without a charge still leaves pay-as-you-go off.
				expect((await state(org)).account.overage_enabled).toBe(false);
				await owner(org).setPayAsYouGo({
					enabled: true,
					monthlyCapMicros: existing,
				});
			});
			await created(f, subscription(f, { metadata }));
			expect((await state(f)).account).toMatchObject({
				plan_version_id: "startup-v1",
				overage_enabled: true,
				hard_spend_limit_micros: kept,
			});
		},
	);
});
