/** Billing overview, own credit caps, plan and top-up catalogs, purchases, payment details and invoices. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { listPurchasedCreditPacks } from "@tedix/db/queries/billing/dashboard";
import { getWorkstationCostCoverage } from "@tedix/db/queries/billing/workstation-cost-coverage";
import {
	BILLING_CATALOG_PLAN_KEYS,
	type BillingCatalogPlan,
	BillingPlanPricingMetadataSchema,
} from "@tedix/api-contract/schemas/billing";
import {
	type CreditAllowance,
	type CreditRefusalCode,
} from "@tedix/api-contract/schemas/billing-credits";
import { TOP_UP_VALID_MONTHS } from "@tedix/api-contract/utils/credit-pricing";
import {
	type CreditPoolSnapshot,
	creditRefusalReason,
	getCreditPoolSnapshot,
} from "@tedix/db/queries/billing/credit-pool";
import { getCreditSubjectUsedCredits } from "@tedix/db/queries/billing/credit-limits";
import { listActiveTopUpPacks } from "@tedix/db/queries/billing/credit-top-ups";
import {
	activeAgentsAmountMicros,
	getPlanAgentPricing,
	listActiveBillingAgents,
} from "@tedix/db/queries/billing/active-agents";
import { getBillingEntitlement } from "@tedix/db/queries/billing/entitlements";
import { getActiveBillingPlanByKey } from "@tedix/db/queries/billing/plans";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { getStripe } from "../../../lib/stripe";
import {
	getStripeEnvironmentConfig,
	resolveStripeEnvironment,
} from "../../../lib/stripe-environment";
import { withAuthorization } from "../../orpc-authorization";
import { type BaseContext, withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { memberCreditUserId, MY_CREDITS_SCOPE } from "../../human-panel-access";
import {
	os,
	requireManagedSettlement,
	readBillingCredits,
	requireCreditPool,
	billingOrganization,
} from "./shared";

/**
 * Credits a typical AI turn needs. The overview answers "could a turn run
 * right now?", not whether one exact request fits, so it asks about one
 * representative call (EUR 0.50 of credits).
 */
const NOMINAL_TURN_CREDITS = 50;

function unblockAction(
	reason: CreditRefusalCode | null,
	snapshot: CreditPoolSnapshot,
): "none" | "top_up" | "upgrade" | "manage_payment" {
	if (reason === "monthly_credit_limit_reached")
		return snapshot.planKey === "starter" ? "upgrade" : "top_up";
	if (reason === "subscription_inactive") return "manage_payment";
	return "none";
}

export const listTopUpPurchasesContract = os.listTopUpPurchases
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

export const getPaymentDetailsContract = os.getPaymentDetails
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

export const listInvoicesContract = os.listInvoices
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

export const getOverviewContract = os.getOverview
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

export const getMyCreditsContract = os.getMyCredits
	.use(withAuth)
	.use(withFleetAuthority)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Every organization member reads only their own credit cap",
			},
			MY_CREDITS_SCOPE,
		),
	)
	.handler(async ({ context }) => {
		const organizationId = billingOrganization(context);
		const userId = memberCreditUserId(context);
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

export const getTediCreditsContract = os.getTediCredits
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

export const listPlansContract = os.listPlans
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

export const listTopUpPacksContract = os.listTopUpPacks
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
