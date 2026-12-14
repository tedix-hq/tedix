import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	listCreditUsageBuckets,
	listDailyCreditUsage,
	listPurchasedCreditPacks,
} from "@tedix/db/queries/billing/dashboard";
import {
	summarizeWorkAttemptOutcomes,
	type WorkAttemptOutcomeSummaryRow,
} from "@tedix/db/queries/work-items/attempt-outcomes";
import {
	listWorkOverEstimate,
	readRunnerUsage,
} from "@tedix/db/queries/work-items/work-cost-queries";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health";
import type { RunnerPlanUsage } from "@tedix/api-contract/schemas/runner-plan-usage";
import { getWorkstationCostCoverage } from "@tedix/db/queries/billing/provider-usage";
import { getOrgCallCostProvenanceGroups } from "@tedix/db/queries/tedi-usage";
/**
 * Billing Router
 * Stripe Checkout, Customer Portal, Tedix credits and the billing overview.
 * Usage is billed and limited in Tedix credits (1 credit = EUR 0.01) from one
 * monthly pool per organization.
 */

/// <reference path="../../../worker-configuration.d.ts" />

import { implement } from "@orpc/server";
import { checkoutBusinessTermsParams } from "../../lib/checkout-business-terms";
import { billingContract } from "@tedix/api-contract/contracts/billing";
import {
	BILLING_CATALOG_PLAN_KEYS,
	type BillingCatalogPlan,
	BillingPlanPricingMetadataSchema,
	SelfServeCheckoutPlanSchema,
	type BillingCredits,
	type CreditAllowance,
	type CreditRefusalCode,
} from "@tedix/api-contract/schemas/billing";
import {
	monthlyAllowanceCredits,
	TOP_UP_VALID_MONTHS,
} from "@tedix/api-contract/utils/credit-pricing";
import {
	BILLING_METER_NAMES,
	BILLING_METER_UNITS,
} from "@tedix/api-contract/utils/billing-meters";
import { getOrgMeterRollup } from "@tedix/db/queries/billing/meters";
import { assignInternalPlan } from "@tedix/db/queries/billing/internal-plan";
import { getOrganizationFeatures } from "@tedix/db/queries/organizations";
import {
	getRuntimeEntitlement,
	runtimeEntitlementIsActive,
} from "@tedix/db/queries/runtime-entitlements";
import {
	listProviderModelRates,
	publishProviderModelRate,
} from "@tedix/db/queries/billing/provider-model-rates";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	type CreditPoolSnapshot,
	creditRefusalReason,
	getCreditPoolSnapshot,
	getCreditSubjectUsedCredits,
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
} from "@tedix/db/queries/billing/credit-pool";
import {
	activeAgentsAmountMicros,
	getPlanAgentPricing,
	listActiveBillingAgents,
} from "@tedix/db/queries/billing/active-agents";
import { recordBillingProviderReconciliation } from "@tedix/db/queries/billing/health";
import {
	correctBillingAccountPeriod,
	getActiveBillingPlanByKey,
	getBillingEntitlement,
} from "@tedix/db/queries/billing/plans";
import {
	getBillingServiceCreditSnapshot,
	setBillingServiceCreditControls,
} from "@tedix/db/queries/billing-service-credits";
import {
	countActiveBuilderSeats,
	getMembersByOrganization,
} from "@tedix/db/queries/organization-members";
import {
	getTediByIdForOrganization,
	getTedisByOrganization,
} from "@tedix/db/queries/tedis";
import { toJsonRecord } from "@tedix/db/utils/json";
import { buildBillingSettingsUrl } from "../../lib/billing-urls";
import { summarizeAgentUsage } from "../../lib/agent-usage-summary";
import { resolveBillingSettlementMode } from "../../lib/billing-settlement-mode";
import { resolveFleetAuthorityDb } from "../../lib/fleet-authority";
import { getStripe } from "../../lib/stripe";
import {
	planSellsPayAsYouGo,
	STRIPE_CREDIT_PAYG_LOOKUP_KEY,
	stripeCheckoutIdempotencyKey,
	stripePlanPriceLookupKey,
} from "../../lib/stripe-billing";
import {
	getStripeEnvironmentConfig,
	resolveStripeEnvironment,
} from "../../lib/stripe-environment";
import { recordVoiceProviderUsage } from "../../lib/voice-provider-usage";
import { readOrganizationAttemptPricing } from "../../services/lane-telemetry";
import { requireOrgId } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, withFleetAuthority } from "../orpc";
import { withAuth, withServiceAuth } from "../orpc-forwarded-identity";

const os = implement(billingContract).$context<BaseContext>();

/**
 * Credits a typical AI turn needs. The overview answers "could a turn run
 * right now?", not whether one exact request fits, so it asks about one
 * representative call (EUR 0.50 of credits).
 */
const NOMINAL_TURN_CREDITS = 50;

async function topUpCheckoutIdempotencyKey(input: {
	organizationId: string;
	packVersionId: string;
	priceId: string;
	stripeEnvironment: "test" | "live";
	successUrl: string;
	cancelUrl: string;
	nowMs: number;
}): Promise<string> {
	const bucket = Math.floor(input.nowMs / (30 * 60 * 1_000));
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			[
				input.organizationId,
				input.packVersionId,
				input.priceId,
				input.stripeEnvironment,
				input.successUrl,
				input.cancelUrl,
				String(bucket),
			].join("\n"),
		),
	);
	return `tedix:credit-top-up-checkout:${Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("")}`;
}

function requireManagedSettlement(context: BaseContext): void {
	if (resolveBillingSettlementMode(context.env) !== "managed") {
		throw baseErrorConstructors.FORBIDDEN({
			message: "Managed billing settlement is not enabled",
		});
	}
}

async function requireStripePriceByLookupKey(
	stripe: Awaited<ReturnType<typeof getStripe>>,
	lookupKey: string,
): Promise<string> {
	const prices = await stripe.prices.list({
		active: true,
		lookup_keys: [lookupKey],
		limit: 1,
	});
	const price = prices.data[0];
	if (!price) {
		throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
			message: `Stripe has no active price with lookup key ${lookupKey}`,
		});
	}
	return price.id;
}

/**
 * Platform billing authority mints spending power: it grants top-up credits,
 * sets an organization's included credits, corrects a billing period and
 * records provider reconciliation. `isPlatformPrincipal` answers true for a
 * TEDI token carrying `platform:admin` in `tediScopes`, which made a second
 * door into the one thing VISION.md says stays owner-held.
 *
 * A tedi is therefore never platform billing authority, whatever its scopes
 * say. Human, operator API key, M2M and service-binding principals are
 * unchanged; these authority procedures have no tedi-runtime caller.
 */
export function requirePlatformBillingAuthority(context: BaseContext): string {
	if (context.authType === "tedi") {
		throw baseErrorConstructors.FORBIDDEN({
			message:
				"Platform billing authority is never held by a tedi principal; credits stay owner-held",
		});
	}
	if (!isPlatformPrincipal(context)) {
		throw baseErrorConstructors.FORBIDDEN({
			message: "Platform billing authority is required",
		});
	}
	return (
		context.user?.sub ??
		context.apiKey?.id ??
		context.serviceAccount?.clientId ??
		context.tediId ??
		"platform-admin"
	);
}

function requireOrganizationBillingAuthority(context: BaseContext): string {
	if (
		!isPlatformPrincipal(context) &&
		context.userRole !== "owner" &&
		context.userRole !== "admin"
	) {
		throw baseErrorConstructors.FORBIDDEN({
			message: "Organization owner or admin authority is required",
		});
	}
	return (
		context.user?.sub ??
		context.apiKey?.id ??
		context.serviceAccount?.clientId ??
		context.tediId ??
		"organization-admin"
	);
}

/** The credits section the billing pages show, from one pool snapshot. */
async function readBillingCredits(
	context: BaseContext,
	organizationId: string,
	snapshot: CreditPoolSnapshot,
): Promise<BillingCredits> {
	const [
		notices,
		tediUsage,
		memberUsage,
		memberTopUps,
		tedis,
		members,
		entitlement,
	] = await Promise.all([
		listCreditNotices(context.db, {
			organizationId,
			periodStart: snapshot.periodStart,
		}),
		listCreditSubjectUsage(context.db, {
			organizationId,
			periodStart: snapshot.periodStart,
			subjectKind: "tedi",
		}),
		listCreditSubjectUsage(context.db, {
			organizationId,
			periodStart: snapshot.periodStart,
			subjectKind: "member",
		}),
		listMemberCreditTopUps(context.db, {
			organizationId,
			periodStart: snapshot.periodStart,
		}),
		getTedisByOrganization(context.db, organizationId),
		getMembersByOrganization(context.db, organizationId, {
			status: "active",
		}),
		getBillingEntitlement(context.db, organizationId),
	]);
	const meterRollup = await getOrgMeterRollup(context.db, {
		organizationId,
		periodStart: snapshot.periodStart,
		periodEnd: snapshot.periodEnd,
		planMetadata: entitlement?.plan.metadata ?? null,
	});
	const tediRows = new Map(tediUsage.map((row) => [row.subjectKey, row]));
	const memberRows = new Map(memberUsage.map((row) => [row.subjectKey, row]));
	// Members are keyed by their sign-in subject, the identity every caller
	// carries when it starts a tool run or a service operation.
	const memberNames = new Map(
		members.map((member) => [
			member.descopeUserId,
			member.name?.trim() || member.email,
		]),
	);
	const memberTopUpRows = new Map<string, typeof memberTopUps>();
	for (const topUp of memberTopUps) {
		const list = memberTopUpRows.get(topUp.userId) ?? [];
		list.push(topUp);
		memberTopUpRows.set(topUp.userId, list);
	}
	return {
		periodStart: snapshot.periodStart,
		periodEnd: snapshot.periodEnd,
		includedCredits: snapshot.includedCredits,
		usedCredits: snapshot.usedCredits,
		remainingIncludedCredits: snapshot.remainingIncludedCredits,
		topUpCredits: snapshot.topUpCredits,
		breakdown: snapshot.breakdown,
		meters: meterRollup.meters.map((meter) => ({
			id: meter.id,
			name: BILLING_METER_NAMES[meter.id],
			unit: BILLING_METER_UNITS[meter.id],
			included: meter.included,
			used: meter.used,
			chargedCredits: meter.chargedCredits,
		})),
		notices,
		payAsYouGo: {
			enabled: snapshot.payAsYouGo.enabled,
			monthlyCapMicros: snapshot.payAsYouGo.monthlyCapMicros,
			spentMicros: snapshot.payAsYouGo.spentMicros,
		},
		tedis: [
			...tedis.map((tedi) => ({
				tediId: tedi.id,
				name: tedi.name,
				usedCredits: tediRows.get(tedi.id)?.usedCredits ?? 0,
				monthlyCapCredits: tediRows.get(tedi.id)?.monthlyCapCredits ?? null,
			})),
			// Usage of a tedi retired since stays visible under its id.
			...tediUsage
				.filter((row) => !tedis.some((tedi) => tedi.id === row.subjectKey))
				.map((row) => ({
					tediId: row.subjectKey,
					name: row.subjectKey,
					usedCredits: row.usedCredits,
					monthlyCapCredits: row.monthlyCapCredits,
				})),
		],
		defaultMemberCapCredits: snapshot.defaultMemberCapCredits,
		members: [
			...memberNames.keys(),
			...memberUsage
				.map((row) => row.subjectKey)
				.filter((key) => !memberNames.has(key)),
		].map((userId) => ({
			userId,
			name: memberNames.get(userId) ?? userId,
			usedCredits: memberRows.get(userId)?.usedCredits ?? 0,
			monthlyCapCredits:
				memberRows.get(userId)?.monthlyCapCredits ??
				snapshot.defaultMemberCapCredits,
			usesDefaultCap:
				memberRows.get(userId)?.usesDefaultCap ??
				snapshot.defaultMemberCapCredits !== null,
			topUpCredits: memberRows.get(userId)?.topUpCredits ?? 0,
			topUps: (memberTopUpRows.get(userId) ?? []).map((topUp) => ({
				credits: topUp.credits,
				grantedBy: topUp.grantedBy,
				reason: topUp.reason,
				createdAt: topUp.createdAt,
			})),
		})),
	};
}

async function requireCreditPool(
	context: BaseContext,
	organizationId: string,
	now: string,
): Promise<CreditPoolSnapshot> {
	const snapshot = await getCreditPoolSnapshot(context.db, {
		organizationId,
		now,
	});
	if (!snapshot) {
		throw baseErrorConstructors.NOT_FOUND({
			message: "Billing account is not configured",
		});
	}
	return snapshot;
}

function unblockAction(
	reason: CreditRefusalCode | null,
	snapshot: CreditPoolSnapshot,
): "none" | "top_up" | "upgrade" | "manage_payment" {
	if (reason === "monthly_credit_limit_reached")
		return snapshot.planKey === "starter" ? "upgrade" : "top_up";
	if (reason === "subscription_inactive") return "manage_payment";
	return "none";
}

// =============================================================================
// CREATE CHECKOUT SESSION
// =============================================================================

const createCheckoutContract = os.createCheckout
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		requireManagedSettlement(context);
		requireOrganizationBillingAuthority(context);
		const { env, organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}

		const stripeEnvironment = resolveStripeEnvironment(env);
		const stripeConfig = getStripeEnvironmentConfig(env, stripeEnvironment);
		const stripe = await getStripe(stripeConfig.secretKey);
		const entitlement = await getBillingEntitlement(context.db, organizationId);
		if (!entitlement) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "Billing account not found",
			});
		}

		const plan = await getActiveBillingPlanByKey(
			context.db,
			input.tier,
			new Date().toISOString(),
		);
		if (!plan) {
			throw baseErrorConstructors.BAD_REQUEST({
				message: `Invalid tier: ${input.tier}`,
			});
		}

		if (
			entitlement.account.stripeEnvironment === stripeEnvironment &&
			entitlement.account.stripeSubscriptionId &&
			["active", "trial", "past_due"].includes(entitlement.account.status)
		) {
			throw baseErrorConstructors.CONFLICT({
				message:
					"An existing Stripe subscription is already linked. Use the billing portal to manage it.",
			});
		}

		const selfServe = SelfServeCheckoutPlanSchema.safeParse(input.tier).success;
		if (selfServe && input.interval !== "month") {
			throw baseErrorConstructors.BAD_REQUEST({
				message: "Solo, Startup and Agency are billed monthly.",
			});
		}

		const osUrl = env.OS_URL;
		const successUrl =
			input.successUrl ?? buildBillingSettingsUrl({ osUrl, state: "success" });
		const cancelUrl =
			input.cancelUrl ?? buildBillingSettingsUrl({ osUrl, state: "cancelled" });

		// Reuse an existing customer. Subscription-mode Checkout creates one
		// automatically when `customer` is omitted; `customer_creation` is valid
		// only for payment-mode sessions.
		const customerId =
			entitlement.account.stripeEnvironment === stripeEnvironment
				? (entitlement.account.stripeCustomerId ?? undefined)
				: undefined;

		// Base subscription, plus the metered pay-as-you-go credit price on a
		// plan that offers it. Nothing is metered until an admin opts in.
		const priceId = await requireStripePriceByLookupKey(
			stripe,
			stripePlanPriceLookupKey(plan, input.interval),
		);
		const lineItems: Array<{ price: string; quantity?: number }> = [
			{ price: priceId, quantity: 1 },
		];
		if (selfServe) {
			const pricing = BillingPlanPricingMetadataSchema.safeParse(
				plan.metadata.pricing,
			);
			if (!pricing.success) {
				throw baseErrorConstructors.BAD_REQUEST({
					message: "This plan is unavailable for checkout.",
				});
			}
			const [builders, agents] = await Promise.all([
				countActiveBuilderSeats(context.db, organizationId),
				listActiveBillingAgents(context.db, {
					organizationId,
					periodStart: entitlement.account.periodStart,
					periodEnd: entitlement.account.periodEnd,
				}),
			]);
			const { includedBuilderSeats, maxBuilderSeats, maxActiveAgents } =
				pricing.data;
			if (
				(maxBuilderSeats !== null && builders > maxBuilderSeats) ||
				(maxActiveAgents !== null && agents.length > maxActiveAgents)
			) {
				throw baseErrorConstructors.BAD_REQUEST({
					message: `${plan.name} does not cover this organization's builder or active agent count. Choose another plan.`,
				});
			}

			const quantities = [
				{ unit: "builder_seat", quantity: builders - includedBuilderSeats },
				{ unit: "active_agent", quantity: agents.length },
			] as const;
			for (const { unit, quantity } of quantities) {
				if (quantity <= 0) continue;
				const price = await requireStripePriceByLookupKey(
					stripe,
					stripePlanPriceLookupKey(plan, "month", unit),
				);
				lineItems.push({ price, quantity });
			}
		}

		const payAsYouGoPriceId = planSellsPayAsYouGo(plan)
			? await requireStripePriceByLookupKey(
					stripe,
					STRIPE_CREDIT_PAYG_LOOKUP_KEY,
				)
			: null;
		if (payAsYouGoPriceId) {
			lineItems.push({ price: payAsYouGoPriceId });
		}

		const checkoutNowMs = Date.now();
		const checkoutBucket = Math.floor(checkoutNowMs / (30 * 60 * 1_000));
		// Stable within the idempotency bucket and always 30-60 minutes ahead.
		const expiresAt = (checkoutBucket + 2) * 30 * 60;
		const idempotencyKey = await stripeCheckoutIdempotencyKey({
			organizationId,
			planVersionId: plan.id,
			lineItems,
			customerId,
			interval: input.interval,
			successUrl,
			cancelUrl,
			nowMs: checkoutNowMs,
		});
		const session = await stripe.checkout.sessions.create(
			{
				mode: "subscription",
				customer: customerId,
				...checkoutBusinessTermsParams({
					hasExistingCustomer: customerId !== undefined,
				}),
				client_reference_id: organizationId,
				line_items: lineItems,
				success_url: successUrl,
				cancel_url: cancelUrl,
				expires_at: expiresAt,
				metadata: {
					organizationId,
					tier: input.tier,
					planVersionId: plan.id,
					stripeEnvironment,
				},
				subscription_data: {
					metadata: {
						organizationId,
						tier: input.tier,
						planVersionId: plan.id,
						stripeEnvironment,
					},
				},
			},
			{ idempotencyKey },
		);

		if (!session.url) {
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message: "Failed to create checkout session",
			});
		}

		return {
			checkoutUrl: session.url,
			sessionId: session.id,
			stripeEnvironment,
		};
	});

const createTopUpCheckoutContract = os.createTopUpCheckout
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		requireManagedSettlement(context);
		requireOrganizationBillingAuthority(context);
		const { env, organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const stripeEnvironment = resolveStripeEnvironment(env);
		const now = new Date();
		const pack = (
			await listActiveTopUpPacks(context.db, {
				stripeEnvironment,
				now: now.toISOString(),
			})
		).find((candidate) => candidate.packKey === input.packKey);
		if (!pack) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "Credit top-up pack is not available",
			});
		}
		const entitlement = await getBillingEntitlement(context.db, organizationId);
		if (
			!entitlement ||
			!["trial", "active"].includes(entitlement.account.status)
		) {
			throw baseErrorConstructors.FORBIDDEN({
				message: "An active billing account is required to buy credits",
			});
		}
		const stripeConfig = getStripeEnvironmentConfig(env, stripeEnvironment);
		const stripe = await getStripe(stripeConfig.secretKey);
		const priceId = await requireStripePriceByLookupKey(
			stripe,
			pack.stripeLookupKey,
		);
		const successUrl =
			input.successUrl ??
			buildBillingSettingsUrl({ osUrl: env.OS_URL, state: "topup-success" });
		const cancelUrl =
			input.cancelUrl ??
			buildBillingSettingsUrl({ osUrl: env.OS_URL, state: "topup-cancelled" });
		const nowMs = now.getTime();
		const bucket = Math.floor(nowMs / (30 * 60 * 1_000));
		const customerParams: Record<string, unknown> = {};
		if (
			entitlement.account.stripeEnvironment === stripeEnvironment &&
			entitlement.account.stripeCustomerId
		) {
			customerParams.customer = entitlement.account.stripeCustomerId;
		} else {
			customerParams.customer_creation = "always";
		}
		const idempotencyKey = await topUpCheckoutIdempotencyKey({
			organizationId,
			packVersionId: pack.id,
			priceId,
			stripeEnvironment,
			successUrl,
			cancelUrl,
			nowMs,
		});
		const topUpMetadata = {
			checkoutKind: "credit_top_up",
			organizationId,
			packVersionId: pack.id,
			stripeEnvironment,
		};
		const session = await stripe.checkout.sessions.create(
			{
				mode: "payment",
				allowed_payment_method_types: ["card"],
				...customerParams,
				...checkoutBusinessTermsParams({
					hasExistingCustomer: "customer" in customerParams,
				}),
				client_reference_id: organizationId,
				line_items: [{ price: priceId, quantity: 1 }],
				success_url: successUrl,
				cancel_url: cancelUrl,
				expires_at: (bucket + 2) * 30 * 60,
				metadata: topUpMetadata,
				payment_intent_data: { metadata: topUpMetadata },
			},
			{ idempotencyKey },
		);
		if (!session.url) {
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message: "Failed to create credit top-up checkout session",
			});
		}
		return {
			checkoutUrl: session.url,
			sessionId: session.id,
			stripeEnvironment,
		};
	});

// =============================================================================
// CREATE CUSTOMER PORTAL SESSION
// =============================================================================

const createPortalContract = os.createPortal
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		requireManagedSettlement(context);
		requireOrganizationBillingAuthority(context);
		const { env, organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}

		const stripeEnvironment = resolveStripeEnvironment(env);
		const stripeConfig = getStripeEnvironmentConfig(env, stripeEnvironment);
		const entitlement = await getBillingEntitlement(context.db, organizationId);
		if (
			!entitlement?.account.stripeCustomerId ||
			entitlement.account.stripeEnvironment !== stripeEnvironment
		) {
			throw baseErrorConstructors.BAD_REQUEST({
				message: "No active subscription. Subscribe first.",
			});
		}

		const stripe = await getStripe(stripeConfig.secretKey);

		const portalSession = await stripe.billingPortal.sessions.create({
			customer: entitlement.account.stripeCustomerId,
			configuration: stripeConfig.portalConfigurationId,
			return_url:
				input.returnUrl ?? buildBillingSettingsUrl({ osUrl: env.OS_URL }),
		});

		return { portalUrl: portalSession.url, stripeEnvironment };
	});

// =============================================================================
// CREDITS
// =============================================================================

function billingOrganization(context: BaseContext): string {
	requireManagedSettlement(context);
	if (!context.organizationId) {
		throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
	}
	return context.organizationId;
}

const DAY_MS = 86_400_000;

const getDailyUsageContract = os.getDailyUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context, input }) => {
		const organizationId = billingOrganization(context);
		const now = new Date();
		const midnight = Date.UTC(
			now.getUTCFullYear(),
			now.getUTCMonth(),
			now.getUTCDate(),
		);
		const nowIso = now.toISOString();
		const snapshot = await requireCreditPool(context, organizationId, nowIso);
		const from =
			input.window === "month"
				? snapshot.periodStart
				: new Date(
						Math.max(
							Date.parse(snapshot.periodStart),
							midnight - (input.window === "30d" ? 29 : 6) * DAY_MS,
						),
					).toISOString();
		const to = snapshot.periodEnd < nowIso ? snapshot.periodEnd : nowIso;
		if (from >= to) return [];

		const rows = await listDailyCreditUsage(context.db, {
			organizationId,
			from,
			to,
			periodStart: snapshot.periodStart,
		});
		const allowance = monthlyAllowanceCredits(snapshot);
		const days = new Map<
			string,
			{
				day: string;
				aiPercent: number;
				toolRunPercent: number;
				toolPercent: number;
			}
		>();
		for (
			let at = Date.parse(from.slice(0, 10));
			at < Date.parse(to);
			at += DAY_MS
		) {
			const day = new Date(at).toISOString().slice(0, 10);
			days.set(day, { day, aiPercent: 0, toolRunPercent: 0, toolPercent: 0 });
		}
		for (const row of rows) {
			const day = days.get(row.day);
			if (!day || allowance === 0) continue;
			const key =
				row.kind === "ai"
					? "aiPercent"
					: row.kind === "code_run"
						? "toolRunPercent"
						: "toolPercent";
			day[key] = (row.credits * 100) / allowance;
		}
		return [...days.values()];
	});

/** Fold the per-kind, tool and effort outcome rows into one row per model. */
function summarizeModelOutcomes(rows: WorkAttemptOutcomeSummaryRow[]) {
	const models = new Map<
		string | null,
		{
			attempts: number;
			succeeded: number;
			successCostMicros: number;
			unpricedSuccess: boolean;
		}
	>();
	for (const row of rows) {
		const model = models.get(row.model) ?? {
			attempts: 0,
			succeeded: 0,
			successCostMicros: 0,
			unpricedSuccess: false,
		};
		model.attempts += row.attempts;
		model.succeeded += row.succeeded;
		if (row.succeeded > 0) {
			if (row.costPerSuccessMicros === null) model.unpricedSuccess = true;
			else model.successCostMicros += row.costPerSuccessMicros * row.succeeded;
		}
		models.set(row.model, model);
	}
	return [...models]
		.map(([model, row]) => ({
			model,
			attempts: row.attempts,
			succeeded: row.succeeded,
			successRate: row.succeeded / row.attempts,
			costPerSuccessUsd:
				row.succeeded > 0 && !row.unpricedSuccess
					? row.successCostMicros / row.succeeded / 1_000_000
					: null,
		}))
		.sort(
			(a, b) =>
				b.attempts - a.attempts || (a.model ?? "").localeCompare(b.model ?? ""),
		);
}

const agentUsageDays = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };

const getAgentUsageContract = os.getAgentUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context, input }) => {
		const orgId = requireOrgId(context);
		const now = Date.now();
		const to = new Date(now).toISOString();
		const from = new Date(
			now - agentUsageDays[input.period] * DAY_MS,
		).toISOString();
		const hourly = input.period === "24h";
		const managed = resolveBillingSettlementMode(context.env) === "managed";
		const platformUsage =
			managed && context.authType !== "tedi" && isPlatformPrincipal(context);
		const [
			runner,
			reports,
			overEstimate,
			credits,
			pool,
			cloudflare,
			bedrockGroups,
			outcomes,
		] = await Promise.all([
			readOrganizationAttemptPricing(context, orgId).then((attemptPricing) =>
				readRunnerUsage(context.db, {
					orgId,
					from,
					to,
					hourly,
					attemptPricing,
				}),
			),
			listDispatcherHealthReports(context.db, orgId),
			listWorkOverEstimate(context.db, { orgId, from, to }),
			managed
				? listCreditUsageBuckets(context.db, {
						organizationId: orgId,
						from,
						to,
						hourly,
					})
				: [],
			managed
				? getCreditPoolSnapshot(context.db, {
						organizationId: orgId,
						now: to,
					})
				: null,
			platformUsage
				? import("../../lib/cloudflare-usage-report").then(
						({ readCloudflareUsageReport }) =>
							readCloudflareUsageReport(context.env, { from, to }),
					)
				: undefined,
			getOrgCallCostProvenanceGroups(context.db, orgId, from, {
				to,
				provider: "aws-bedrock",
			}),
			summarizeWorkAttemptOutcomes(context.db, {
				orgId,
				since: from,
				until: to,
				limit: 1000,
				includeProjectCosts: true,
			}),
		]);
		const bedrock = {
			calls: 0,
			tokens: 0,
			estimatedCostUsd: null as number | null,
			unpricedCalls: 0,
		};
		for (const group of bedrockGroups) {
			bedrock.calls += group.rowCount;
			bedrock.tokens += group.totalTokens;
			if (
				group.dataQuality === "ok" &&
				group.costBasis === "governed_estimate" &&
				group.hasCost
			)
				bedrock.estimatedCostUsd =
					(bedrock.estimatedCostUsd ?? 0) + group.costUsd;
			else bedrock.unpricedCalls += group.rowCount;
		}
		const limits = new Map<string, RunnerPlanUsage>();
		const addReading = (key: string, reading: RunnerPlanUsage) => {
			const latest = limits.get(key);
			if (
				reading.observedAt <= now &&
				(!latest || reading.observedAt > latest.observedAt)
			)
				limits.set(key, reading);
		};
		for (const report of reports) {
			for (const [provider, reading] of Object.entries(
				report.duty?.planUsage ?? {},
			)) {
				addReading(provider, reading);
			}
			for (const provider of report.duty?.providers ?? []) {
				if (provider.planUsage)
					addReading(`host:${report.reporterId}:${provider.id}`, {
						...provider.planUsage,
						label: provider.name,
					});
			}
		}
		if (pool) {
			const allowance = monthlyAllowanceCredits(pool);
			const durationMinutes =
				(Date.parse(pool.periodEnd) - Date.parse(pool.periodStart)) / 60_000;
			limits.set("tedix-credits", {
				source: "billing",
				observedAt: now,
				windows: [
					{
						name: "Monthly allowance",
						usedPercent:
							allowance > 0
								? Math.min(100, (pool.usedCredits * 100) / allowance)
								: undefined,
						resetAt: Date.parse(pool.periodEnd),
						durationMinutes:
							durationMinutes > 0 ? Math.round(durationMinutes) : undefined,
					},
				],
			});
		}
		const projectCosts = new Map(
			outcomes.projectCosts?.map((row) => [
				row.projectId,
				row.costPerCompletedItemUsd,
			]),
		);
		return {
			from,
			to,
			...runner,
			summary: summarizeAgentUsage({
				from,
				to,
				hourly,
				groups: runner.groups,
				credits,
				creditFx: pool?.creditFx ?? null,
			}),
			projects: runner.projects.map((project) => ({
				...project,
				costPerCompletedItemUsd: projectCosts.get(project.projectId) ?? null,
			})),
			credits,
			overEstimate,
			modelOutcomes: summarizeModelOutcomes(outcomes.rows),
			creditFx: pool?.creditFx ?? null,
			bedrock: bedrock.calls > 0 ? bedrock : undefined,
			cloudflare,
			limits: Object.fromEntries(limits),
		};
	});

const listTopUpPurchasesContract = os.listTopUpPurchases
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context }) => {
		return listPurchasedCreditPacks(context.db, billingOrganization(context));
	});

async function getStripeBillingCustomer(context: BaseContext) {
	const organizationId = billingOrganization(context);
	const environment = resolveStripeEnvironment(context.env);
	const entitlement = await getBillingEntitlement(context.db, organizationId);
	const account = entitlement?.account;
	if (!account?.stripeCustomerId || account.stripeEnvironment !== environment)
		return null;
	const stripe = await getStripe(
		getStripeEnvironmentConfig(context.env, environment).secretKey,
	);
	return {
		stripe,
		customerId: account.stripeCustomerId,
		subscriptionId: account.stripeSubscriptionId,
	};
}

const getPaymentDetailsContract = os.getPaymentDetails
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context }) => {
		const billing = await getStripeBillingCustomer(context);
		if (!billing) return { email: null, method: null };
		const { stripe, customerId, subscriptionId } = billing;
		const [customer, subscription] = await Promise.all([
			stripe.customers.retrieve(customerId, {
				expand: ["invoice_settings.default_payment_method"],
			}),
			subscriptionId
				? stripe.subscriptions.retrieve(subscriptionId, {
						expand: ["default_payment_method"],
					})
				: null,
		]);
		if (customer.deleted) return { email: null, method: null };
		const method =
			subscription?.default_payment_method ??
			customer.invoice_settings.default_payment_method;
		const paymentMethod = typeof method === "object" ? method : null;
		const card = paymentMethod?.card;
		const bankAccount =
			paymentMethod?.sepa_debit ??
			paymentMethod?.us_bank_account ??
			paymentMethod?.bacs_debit;
		return {
			email: customer.email,
			method: card
				? `${card.brand.toUpperCase()} ending in ${card.last4}`
				: bankAccount?.last4
					? `Bank account ending in ${bankAccount.last4}`
					: method || customer.default_source
						? "Payment method on file"
						: null,
		};
	});

const listInvoicesContract = os.listInvoices
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const billing = await getStripeBillingCustomer(context);
		if (!billing) return { invoices: [], nextCursor: null };
		const page = await billing.stripe.invoices.list({
			customer: billing.customerId,
			limit: 25,
			starting_after: input.cursor,
		});
		return {
			invoices: page.data
				.filter((invoice) => invoice.status !== "draft")
				.map((invoice) => ({
					id: invoice.id,
					number: invoice.number,
					issuedAt: new Date(
						(invoice.status_transitions.finalized_at ?? invoice.created) * 1000,
					).toISOString(),
					amountMinor: invoice.total,
					currency: invoice.currency,
					url: invoice.hosted_invoice_url ?? null,
				})),
			nextCursor: page.has_more ? (page.data.at(-1)?.id ?? null) : null,
		};
	});

const getOverviewContract = os.getOverview
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context }) => {
		requireManagedSettlement(context);
		const { env, organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const now = new Date().toISOString();
		const snapshot = await requireCreditPool(context, organizationId, now);
		const [credits, workstationCostCoverage, agentItems, agentPricing] =
			await Promise.all([
				readBillingCredits(context, organizationId, snapshot),
				getWorkstationCostCoverage(context.db, {
					organizationId,
					periodStart: snapshot.periodStart,
					periodEnd: snapshot.periodEnd,
				}),
				listActiveBillingAgents(context.db, {
					organizationId,
					periodStart: snapshot.periodStart,
					periodEnd: snapshot.periodEnd,
				}),
				getPlanAgentPricing(context.db, snapshot.planVersionId),
			]);
		// Same rule as the admission gate, asked about one typical turn.
		const blockingReason = creditRefusalReason(snapshot, {
			now,
			credits: NOMINAL_TURN_CREDITS,
		});
		const stripeEnvironment = resolveStripeEnvironment(env);
		const usesStripe = snapshot.stripeEnvironment === stripeEnvironment;
		return {
			stripeEnvironment,
			account: {
				status: snapshot.status,
				billingMode: snapshot.billingMode,
				periodStart: snapshot.periodStart,
				periodEnd: snapshot.periodEnd,
				hasStripeCustomer: usesStripe && snapshot.stripeCustomerId !== null,
				hasIncludedCreditsOverride: snapshot.includedCreditsOverride !== null,
				hasPaidPlan:
					(snapshot.status === "active" || snapshot.status === "past_due") &&
					(snapshot.billingMode === "invoice" ||
						(snapshot.billingMode === "stripe" &&
							usesStripe &&
							!!snapshot.stripeSubscriptionId)),
			},
			plan: {
				key: snapshot.planKey,
				name: snapshot.planName,
				priceMicros: snapshot.planPriceMicros,
				currency: "eur" as const,
				includedCredits: snapshot.includedCredits,
			},
			agents: {
				activeCount: agentItems.length,
				unitPriceMicros: agentPricing.activeAgentMicros,
				amountMicros: activeAgentsAmountMicros(agentItems.length, agentPricing),
				currency: "eur" as const,
				items: agentItems,
			},
			credits,
			admission: {
				available: blockingReason === null,
				blockingReason,
				unblockAction: unblockAction(blockingReason, snapshot),
			},
			workstationCostCoverage,
		};
	});

/** One tedi's or member's own cap, as the admission gate counts it now. */
async function readCreditAllowance(
	context: BaseContext,
	organizationId: string,
	subject: { kind: "tedi" | "member"; key: string },
): Promise<CreditAllowance> {
	const snapshot = await getCreditPoolSnapshot(context.db, {
		organizationId,
		now: new Date().toISOString(),
		subject:
			subject.kind === "tedi"
				? { tediId: subject.key }
				: { userId: subject.key },
	});
	if (!snapshot) {
		throw baseErrorConstructors.NOT_FOUND({
			message: "Billing account is not configured",
		});
	}
	const cap = subject.kind === "tedi" ? snapshot.tediCap : snapshot.memberCap;
	// The snapshot counts use (with held credits) only for a capped subject.
	const usedCredits =
		cap === null
			? await getCreditSubjectUsedCredits(context.db, {
					organizationId,
					periodStart: snapshot.periodStart,
					subjectKind: subject.kind,
					subjectKey: subject.key,
				})
			: subject.kind === "tedi"
				? snapshot.tediUsedCredits
				: snapshot.memberUsedCredits;
	return {
		periodStart: snapshot.periodStart,
		periodEnd: snapshot.periodEnd,
		usedCredits,
		capCredits: cap,
		remainingCredits: cap === null ? null : Math.max(cap - usedCredits, 0),
	};
}

const getMyCreditsContract = os.getMyCredits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Every organization member reads only their own credit cap",
			},
			"billing:read",
		),
	)
	.handler(async ({ context }) => {
		const organizationId = billingOrganization(context);
		const userId = context.authType === "user" ? context.user?.sub : undefined;
		if (!userId) {
			throw baseErrorConstructors.FORBIDDEN({
				message: "Only a signed-in member has a member credit cap",
			});
		}
		return readCreditAllowance(context, organizationId, {
			kind: "member",
			key: userId,
		});
	});

const getTediCreditsContract = os.getTediCredits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("tedis:read", "tedis:read"))
	.handler(async ({ context, input }) => {
		const organizationId = billingOrganization(context);
		const tedi = await getTediByIdForOrganization(
			context.db,
			input.tediId,
			organizationId,
		);
		if (!tedi) {
			throw baseErrorConstructors.NOT_FOUND({ message: "Tedi not found" });
		}
		return readCreditAllowance(context, organizationId, {
			kind: "tedi",
			key: tedi.id,
		});
	});

const listPlansContract = os.listPlans
	.use(withAuth)
	.use(withFleetAuthority)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The plan catalog is readable by every organization member",
			},
			"billing:read",
		),
	)
	.handler(async ({ context }) => {
		requireManagedSettlement(context);
		const now = new Date().toISOString();
		const plans = await Promise.all(
			BILLING_CATALOG_PLAN_KEYS.map((planKey) =>
				getActiveBillingPlanByKey(context.db, planKey, now),
			),
		);
		// A plan version without seat and agent prices is not on sale.
		return plans.flatMap((plan): BillingCatalogPlan[] => {
			const pricing = BillingPlanPricingMetadataSchema.safeParse(
				plan?.metadata.pricing,
			);
			if (!plan || !pricing.success) return [];
			return [
				{
					key: plan.planKey,
					name: plan.name,
					priceMicros: plan.monthlyPriceMicros,
					currency: "eur",
					includedCredits: plan.includedMonthlyCredits,
					pricing: {
						...pricing.data,
						organizationFeeMicros: plan.monthlyPriceMicros,
					},
				},
			];
		});
	});

const listTopUpPacksContract = os.listTopUpPacks
	.use(withAuth)
	.use(withFleetAuthority)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The top-up catalog is readable by every organization member",
			},
			"billing:read",
		),
	)
	.handler(async ({ context }) => {
		requireManagedSettlement(context);
		const packs = await listActiveTopUpPacks(context.db, {
			stripeEnvironment: resolveStripeEnvironment(context.env),
			now: new Date().toISOString(),
		});
		return packs.map((pack) => ({
			packKey: pack.packKey,
			credits: pack.credits,
			priceMicros: pack.priceMicros,
			currency: "eur" as const,
			validMonths: TOP_UP_VALID_MONTHS as 12,
		}));
	});

const setCreditCapsContract = os.setCreditCaps
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const actor = requireOrganizationBillingAuthority(context);
		const tedis = new Set(
			(await getTedisByOrganization(context.db, organizationId)).map(
				(tedi) => tedi.id,
			),
		);
		const unknownTedi = (input.tediCaps ?? []).find(
			(cap) => !tedis.has(cap.tediId),
		);
		if (unknownTedi) {
			throw baseErrorConstructors.NOT_FOUND({
				message: `Tedi ${unknownTedi.tediId} is not part of this organization`,
			});
		}
		const now = new Date().toISOString();
		await setCreditCaps(context.db, {
			organizationId,
			caps: [
				...(input.tediCaps ?? []).map((cap) => ({
					subjectKind: "tedi" as const,
					subjectKey: cap.tediId,
					monthlyCapCredits: cap.monthlyCapCredits,
				})),
				...(input.memberCaps ?? []).map((cap) => ({
					subjectKind: "member" as const,
					subjectKey: cap.userId,
					monthlyCapCredits: cap.monthlyCapCredits,
				})),
			],
			defaultMemberCapCredits: input.defaultMemberCapCredits,
			updatedBy: actor,
			now,
		});
		return readBillingCredits(
			context,
			organizationId,
			await requireCreditPool(context, organizationId, now),
		);
	});

const topUpMemberContract = os.topUpMember
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const actor = requireOrganizationBillingAuthority(context);
		const members = await getMembersByOrganization(context.db, organizationId, {
			status: "active",
		});
		if (!members.some((member) => member.descopeUserId === input.userId)) {
			throw baseErrorConstructors.NOT_FOUND({
				message: `Member ${input.userId} is not part of this organization`,
			});
		}
		const now = new Date().toISOString();
		const snapshot = await requireCreditPool(context, organizationId, now);
		await grantMemberCreditTopUp(context.db, {
			id: crypto.randomUUID(),
			organizationId,
			periodStart: snapshot.periodStart,
			userId: input.userId,
			credits: input.credits,
			grantedBy: actor,
			reason: input.reason ?? null,
			idempotencyKey: input.idempotencyKey,
			now,
		});
		return readBillingCredits(
			context,
			organizationId,
			await requireCreditPool(context, organizationId, now),
		);
	});

const resetCreditUsageContract = os.resetCreditUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		// A cap is the owner's limit on a tedi; a tedi never lifts its own.
		if (context.authType === "tedi") {
			throw baseErrorConstructors.FORBIDDEN({
				message: "A tedi cannot reset credit usage",
			});
		}
		const actor = requireOrganizationBillingAuthority(context);
		const now = new Date().toISOString();
		const snapshot = await requireCreditPool(context, organizationId, now);
		const known =
			input.subjectKind === "tedi"
				? (await getTedisByOrganization(context.db, organizationId)).some(
						(tedi) => tedi.id === input.subjectKey,
					)
				: (
						await getMembersByOrganization(context.db, organizationId, {
							status: "active",
						})
					).some((member) => member.descopeUserId === input.subjectKey);
		// A retired tedi or former member keeps its usage row this period.
		const hasUsage = (
			await listCreditSubjectUsage(context.db, {
				organizationId,
				periodStart: snapshot.periodStart,
				subjectKind: input.subjectKind,
			})
		).some((row) => row.subjectKey === input.subjectKey);
		if (!known && !hasUsage) {
			throw baseErrorConstructors.NOT_FOUND({
				message: `No ${input.subjectKind} ${input.subjectKey} in this organization`,
			});
		}
		const reset = await resetCreditSubjectUsage(context.db, {
			id: crypto.randomUUID(),
			organizationId,
			periodStart: snapshot.periodStart,
			subjectKind: input.subjectKind,
			subjectKey: input.subjectKey,
			reason: input.reason ?? null,
			actor: { id: actor, type: context.authType ?? "user" },
			now,
		});
		if (!reset) {
			throw baseErrorConstructors.CONFLICT({
				message: "The billing period changed; re-read usage and retry",
			});
		}
		return readBillingCredits(
			context,
			organizationId,
			await requireCreditPool(context, organizationId, now),
		);
	});

const setPayAsYouGoContract = os.setPayAsYouGo
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		requireOrganizationBillingAuthority(context);
		const now = new Date().toISOString();
		const before = await requireCreditPool(context, organizationId, now);
		if (input.enabled && !before.payAsYouGo.allowed) {
			throw baseErrorConstructors.BAD_REQUEST({
				message: `The ${before.planName} plan does not offer pay-as-you-go`,
			});
		}
		await setPayAsYouGo(context.db, {
			organizationId,
			enabled: input.enabled,
			monthlyCapMicros: input.monthlyCapMicros,
			now,
		});
		return readBillingCredits(
			context,
			organizationId,
			await requireCreditPool(context, organizationId, now),
		);
	});

const setAccountCreditsContract = os.setAccountCredits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const now = new Date().toISOString();
		let result: Awaited<ReturnType<typeof setAccountCredits>>;
		try {
			result = await setAccountCredits(context.db, {
				organizationId: input.organizationId,
				includedCreditsOverride: input.includedCreditsOverride,
				reason: input.reason,
				actor: { id: actor, type: context.authType ?? "user" },
				now,
			});
		} catch (error) {
			throw baseErrorConstructors.CONFLICT({
				message:
					error instanceof Error ? error.message : "Credit override failed",
			});
		}
		if (!result) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "Billing account is not configured",
			});
		}
		const snapshot = await requireCreditPool(
			context,
			input.organizationId,
			now,
		);
		return {
			organizationId: input.organizationId,
			includedCredits: snapshot.includedCredits,
			includedCreditsOverride: snapshot.includedCreditsOverride,
			entitlementVersion: result.entitlementVersion,
		};
	});

const grantTopUpCreditsContract = os.grantTopUpCredits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const now = new Date();
		const expires = new Date(now);
		expires.setUTCMonth(expires.getUTCMonth() + TOP_UP_VALID_MONTHS);
		const topUp = await grantTopUpCredits(context.db, {
			id: crypto.randomUUID(),
			organizationId: input.organizationId,
			credits: input.credits,
			sourceType: "operator_grant",
			sourceRef: actor,
			idempotencyKey: `operator-top-up:${input.organizationId}:${input.idempotencyKey}`,
			expiresAt: expires.toISOString(),
			metadata: { actor, reason: input.reason },
			now: now.toISOString(),
		});
		return {
			topUpId: topUp.id,
			credits: topUp.credits,
			expiresAt: topUp.expiresAt,
		};
	});

const recordVoiceProviderUsageContract = os.recordVoiceProviderUsage
	.use(withServiceAuth)
	.use(withFleetAuthority)
	.handler(async ({ context, input }) =>
		recordVoiceProviderUsage(resolveFleetAuthorityDb(context.env), input),
	);

const assignInternalPlanContract = os.assignInternalPlan
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const now = new Date().toISOString();
		let assignment: { alreadyAssigned: boolean };
		try {
			assignment = await assignInternalPlan(
				context.db,
				input,
				{ id: actor, type: context.authType ?? "user" },
				now,
			);
		} catch (error) {
			throw baseErrorConstructors.CONFLICT({
				message:
					error instanceof Error
						? error.message
						: "Internal plan assignment failed",
			});
		}
		const entitlement = await getBillingEntitlement(
			context.db,
			input.organizationId,
		);
		const runtime = await getRuntimeEntitlement(
			context.db,
			input.organizationId,
		);
		const features = await getOrganizationFeatures(
			context.db,
			input.organizationId,
		);
		if (
			!entitlement ||
			!runtime ||
			!features ||
			entitlement.account.billingMode !== "internal"
		) {
			throw baseErrorConstructors.CONFLICT({
				message:
					"Internal plan assignment was superseded; read current entitlement",
			});
		}
		return {
			organizationId: input.organizationId,
			planVersionId: entitlement.plan.id,
			billingMode: "internal" as const,
			...assignment,
			features,
			runtime,
			active: runtimeEntitlementIsActive(runtime, Date.parse(now)),
			settlementMode: resolveBillingSettlementMode(context.env),
			allowOverage: entitlement.plan.allowOverage,
		};
	});

const correctBillingPeriodContract = os.correctBillingPeriod
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const account = await correctBillingAccountPeriod(context.db, {
			organizationId: input.organizationId,
			periodStart: input.periodStart,
			periodEnd: input.periodEnd,
			now: new Date().toISOString(),
			reason: `${input.reason} (by ${actor})`,
		});
		return {
			organizationId: account.organizationId,
			periodStart: account.periodStart,
			periodEnd: account.periodEnd,
			entitlementVersion: account.entitlementVersion,
		};
	});

const setServiceCreditControlsContract = os.setServiceCreditControls
	.use(withAuth)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Owner/admin billing authority is checked in the handler",
			},
			"billing:write",
		),
	)
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const actor = requireOrganizationBillingAuthority(context);
		const now = new Date().toISOString();
		await setBillingServiceCreditControls(context.db, {
			organizationId,
			serviceKey: input.serviceKey,
			enabled: input.enabled,
			monthlyCreditLimit: input.monthlyCreditLimit,
			perTediMonthlyLimit: input.perTediMonthlyLimit,
			monthlyProviderCostLimitMicros: input.monthlyProviderCostLimitMicros,
			updatedBy: actor,
			now,
		});
		const snapshot = await getBillingServiceCreditSnapshot(
			context.db,
			organizationId,
			input.serviceKey,
			now,
		);
		if (!snapshot) {
			throw baseErrorConstructors.NOT_FOUND({
				message: "Service credit entitlement is not configured",
			});
		}
		return { snapshot };
	});

const recordProviderCostEvidenceContract = os.recordProviderCostEvidence
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		requirePlatformBillingAuthority(context);
		const { recordProviderCostEvidence } =
			await import("../../services/provider-cost-evidence");
		return recordProviderCostEvidence(context, input);
	});

const recordProviderReconciliationContract = os.recordProviderReconciliation
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const actor = requirePlatformBillingAuthority(context);
		const row = await recordBillingProviderReconciliation(
			resolveFleetAuthorityDb(context.env),
			{
				id: crypto.randomUUID(),
				provider: input.provider,
				providerResource: input.providerResource,
				periodStart: input.periodStart,
				periodEnd: input.periodEnd,
				providerCostMicros: input.providerCostMicros,
				evidenceRef: input.evidenceRef,
				reconciledBy: actor,
				approved: input.approved,
				metadata:
					input.metadata === undefined
						? undefined
						: toJsonRecord(input.metadata),
				now: new Date().toISOString(),
			},
		);
		return {
			id: row.id,
			status: row.status,
			ledgerCostMicros: row.ledgerCostMicros,
			providerCostMicros: row.providerCostMicros,
			varianceMicros: row.varianceMicros,
			usageRowCount: row.usageRowCount,
			reconciledAt: row.reconciledAt,
		};
	});

// =============================================================================
// EXPORT
// =============================================================================

const listProviderModelRatesContract = os.listProviderModelRates
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		requirePlatformBillingAuthority(context);
		return {
			rates: await listProviderModelRates(
				resolveFleetAuthorityDb(context.env),
				input,
			),
		};
	});
const publishProviderModelRateContract = os.publishProviderModelRate
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const publishedBy = requirePlatformBillingAuthority(context);
		const row = await publishProviderModelRate(
			resolveFleetAuthorityDb(context.env),
			{
				...input,
				id: crypto.randomUUID(),
				publishedBy,
				publishedAt: new Date().toISOString(),
			},
		);
		if (!row)
			throw baseErrorConstructors.CONFLICT({
				message:
					"Rate publication conflicts with an existing version, correction leaf, or publication/verification time",
			});
		return row;
	});

const listHistoricalExposuresContract = os.listHistoricalExposures
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:read"))
	.handler(async ({ context, input }) =>
		(
			await import("./billing/historical-exposure")
		).listHistoricalExposuresHandler(context, input),
	);
const recordHistoricalFreshDecisionContract = os.recordHistoricalFreshDecision
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) =>
		(
			await import("./billing/historical-exposure")
		).recordHistoricalFreshDecisionHandler(context, input),
	);
const revokeHistoricalFreshDecisionContract = os.revokeHistoricalFreshDecision
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) =>
		(
			await import("./billing/historical-exposure")
		).revokeHistoricalFreshDecisionHandler(context, input),
	);
const revokeHistoricalFreshExecutionContract = os.revokeHistoricalFreshExecution
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) =>
		(
			await import("./billing/historical-exposure")
		).revokeHistoricalFreshExecutionHandler(context, input),
	);
const getCloudflareCostsContract = os.getCloudflareCosts
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		requirePlatformBillingAuthority(context);
		const { listCloudflareDailyCosts } =
			await import("@tedix/db/queries/billing/cloudflare-costs");
		return {
			rows: await listCloudflareDailyCosts(
				resolveFleetAuthorityDb(context.env),
				`${input.day.slice(0, 7)}-01`,
				input.day,
			),
		};
	});
const getPlatformCostMarginContract = os.getPlatformCostMargin
	.use(withAuth)
	.use(withFleetAuthority)
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		requirePlatformBillingAuthority(context);
		const { getPlatformCostMargin } =
			await import("@tedix/db/queries/billing/platform-cost-margin");
		return getPlatformCostMargin(resolveFleetAuthorityDb(context.env), {
			from: input.from,
			to: input.to,
		});
	});

export const billingContractRouter = os.router({
	getCloudflareCosts: getCloudflareCostsContract,
	getPlatformCostMargin: getPlatformCostMarginContract,
	revokeHistoricalFreshExecution: revokeHistoricalFreshExecutionContract,
	listHistoricalExposures: listHistoricalExposuresContract,
	recordHistoricalFreshDecision: recordHistoricalFreshDecisionContract,
	revokeHistoricalFreshDecision: revokeHistoricalFreshDecisionContract,
	listProviderModelRates: listProviderModelRatesContract,
	publishProviderModelRate: publishProviderModelRateContract,
	createCheckout: createCheckoutContract,
	createTopUpCheckout: createTopUpCheckoutContract,
	createPortal: createPortalContract,
	getOverview: getOverviewContract,
	getMyCredits: getMyCreditsContract,
	getTediCredits: getTediCreditsContract,
	getDailyUsage: getDailyUsageContract,
	getAgentUsage: getAgentUsageContract,
	listTopUpPurchases: listTopUpPurchasesContract,
	getPaymentDetails: getPaymentDetailsContract,
	listInvoices: listInvoicesContract,
	listPlans: listPlansContract,
	listTopUpPacks: listTopUpPacksContract,
	setCreditCaps: setCreditCapsContract,
	topUpMember: topUpMemberContract,
	resetCreditUsage: resetCreditUsageContract,
	setPayAsYouGo: setPayAsYouGoContract,
	setAccountCredits: setAccountCreditsContract,
	recordVoiceProviderUsage: recordVoiceProviderUsageContract,
	grantTopUpCredits: grantTopUpCreditsContract,
	assignInternalPlan: assignInternalPlanContract,
	correctBillingPeriod: correctBillingPeriodContract,
	setServiceCreditControls: setServiceCreditControlsContract,
	recordProviderCostEvidence: recordProviderCostEvidenceContract,
	recordProviderReconciliation: recordProviderReconciliationContract,
});
