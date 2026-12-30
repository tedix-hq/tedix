/** Stripe Checkout and Customer Portal sessions. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type * as z from "zod";
import { checkoutBusinessTermsParams } from "../../../lib/checkout-business-terms";
import {
	BillingPlanPricingMetadataSchema,
	type CheckoutInputSchema,
	SelfServeCheckoutPlanSchema,
} from "@tedix/api-contract/schemas/billing";
import { billingPlanFitReasons } from "@tedix/api-contract/utils/billing-plan-fit";
import { listActiveTopUpPacks } from "@tedix/db/queries/billing/top-up-packs";
import { listActiveBillingAgents } from "@tedix/db/queries/billing/active-agents";
import { getBillingEntitlement } from "@tedix/db/queries/billing/entitlements";
import { getActiveBillingPlanByKey } from "@tedix/db/queries/billing/plans";
import { countActiveBuilderSeats } from "@tedix/db/queries/member-seats";
import {
	buildBillingSettingsUrl,
	requireOsReturnUrl,
} from "../../../lib/billing-urls";
import { getStripe } from "../../../lib/stripe";
import {
	planSellsPayAsYouGo,
	STRIPE_CREDIT_PAYG_LOOKUP_KEY,
	STRIPE_PAYG_CAP_METADATA_KEY,
	stripeCheckoutIdempotencyKey,
	stripePlanPriceLookupKey,
} from "../../../lib/stripe-billing";
import {
	getStripeEnvironmentConfig,
	resolveStripeEnvironment,
} from "../../../lib/stripe-environment";
import { withAuthorization } from "../../orpc-authorization";
import { organizationOsOrigins } from "../../organization-os-origin";
import { type BaseContext, withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import {
	requireManagedSettlement,
	requireOrganizationBillingAuthority,
} from "./authority";
import { os } from "./shared";
import {
	requireStripePrice,
	requireStripePriceByLookupKey,
	type StripePrice,
	topUpCheckoutIdempotencyKey,
} from "./checkout-stripe";

/**
 * The organization's own OS host, so Stripe never returns people to the shared
 * launcher. Sessions are per host, so the host the request came from wins, but
 * only when it is one of this organization's hosts.
 */
async function billingOsUrl(context: BaseContext): Promise<string> {
	const origins = await organizationOsOrigins(context);
	const requestOrigin = context.headers.get("Origin");
	return (
		origins.find((origin) => origin === requestOrigin) ??
		origins[0] ??
		context.env.OS_URL
	);
}

type SubscriptionLineKind = "plan" | "builder_seat" | "active_agent";

/**
 * Everything a subscription Checkout sells: the plan, extra builder seats and
 * active agents, then metered pay-as-you-go. Checkout and its preview both
 * build on this, so the amount named before payment is the one Stripe asks for.
 */
async function resolveSubscriptionCheckout(
	context: BaseContext,
	organizationId: string,
	input: Pick<z.output<typeof CheckoutInputSchema>, "tier" | "interval">,
) {
	const stripeEnvironment = resolveStripeEnvironment(context.env);
	const stripeConfig = getStripeEnvironmentConfig(
		context.env,
		stripeEnvironment,
	);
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

	const lines: Array<{
		kind: SubscriptionLineKind;
		price: StripePrice;
		quantity: number;
	}> = [
		{
			kind: "plan",
			price: await requireStripePrice(
				stripe,
				stripePlanPriceLookupKey(plan, input.interval),
			),
			quantity: 1,
		},
	];
	let activeAgents: string[] = [];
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
		const reasons = billingPlanFitReasons(
			{ name: plan.name, pricing: pricing.data },
			{ builders, activeAgents: agents.length },
		);
		if (reasons.length) {
			throw baseErrorConstructors.BAD_REQUEST({
				message: `${reasons.join(" ")} Choose another plan.`,
			});
		}
		activeAgents = agents.map((agent) => agent.name);

		const quantities = [
			{
				kind: "builder_seat",
				quantity: builders - pricing.data.includedBuilderSeats,
			},
			{ kind: "active_agent", quantity: agents.length },
		] as const;
		for (const { kind, quantity } of quantities) {
			if (quantity <= 0) continue;
			const price = await requireStripePrice(
				stripe,
				stripePlanPriceLookupKey(plan, "month", kind),
			);
			lines.push({ kind, price, quantity });
		}
	}

	const payAsYouGoPriceId = planSellsPayAsYouGo(plan)
		? await requireStripePriceByLookupKey(stripe, STRIPE_CREDIT_PAYG_LOOKUP_KEY)
		: null;
	return {
		stripe,
		stripeEnvironment,
		entitlement,
		plan,
		lines,
		activeAgents,
		payAsYouGoPriceId,
	};
}

export const previewCheckoutContract = os.previewCheckout
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ context, input }) => {
		requireManagedSettlement(context);
		requireOrganizationBillingAuthority(context);
		const { organizationId } = context;
		if (!organizationId) {
			throw baseErrorConstructors.FORBIDDEN({ message: "No organization" });
		}
		const { plan, lines, activeAgents, payAsYouGoPriceId } =
			await resolveSubscriptionCheckout(context, organizationId, input);
		const currency = plan.currency;
		const priced = lines.map(({ kind, price, quantity }) => {
			if (
				price.currency !== currency ||
				price.billing_scheme !== "per_unit" ||
				price.unit_amount === null
			) {
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "The amount due today could not be worked out.",
				});
			}
			return { kind, quantity, amountMinor: price.unit_amount * quantity };
		});
		return {
			planName: plan.name,
			currency,
			dueTodayMinor: priced.reduce((sum, line) => sum + line.amountMinor, 0),
			lines: priced,
			activeAgents,
			payAsYouGo: payAsYouGoPriceId !== null,
		};
	});

export const createCheckoutContract = os.createCheckout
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
		const inputSuccessUrl = requireOsReturnUrl(
			input.successUrl,
			env.OS_URL,
			"successUrl",
		);
		const inputCancelUrl = requireOsReturnUrl(
			input.cancelUrl,
			env.OS_URL,
			"cancelUrl",
		);

		const {
			stripe,
			stripeEnvironment,
			entitlement,
			plan,
			lines,
			payAsYouGoPriceId,
		} = await resolveSubscriptionCheckout(context, organizationId, input);

		const payAsYouGoMonthlyCapMicros = input.payAsYouGoMonthlyCapMicros ?? null;
		if (payAsYouGoMonthlyCapMicros !== null && !payAsYouGoPriceId) {
			throw baseErrorConstructors.BAD_REQUEST({
				message: `The ${plan.name} plan does not offer pay-as-you-go`,
			});
		}

		const osUrl = await billingOsUrl(context);
		const successUrl =
			inputSuccessUrl ?? buildBillingSettingsUrl({ osUrl, state: "success" });
		const cancelUrl =
			inputCancelUrl ?? buildBillingSettingsUrl({ osUrl, state: "cancelled" });

		// Reuse an existing customer. Subscription-mode Checkout creates one
		// automatically when `customer` is omitted; `customer_creation` is valid
		// only for payment-mode sessions.
		const customerId =
			entitlement.account.stripeEnvironment === stripeEnvironment
				? (entitlement.account.stripeCustomerId ?? undefined)
				: undefined;
		const customerEmail = customerId
			? undefined
			: context.user?.email?.trim() || undefined;

		// Nothing is metered until an owner opts in, here with a monthly limit or
		// later under Billing > Limits.
		const lineItems: Array<{ price: string; quantity?: number }> = lines.map(
			({ price, quantity }) => ({ price: price.id, quantity }),
		);

		// A plan that costs nothing before any discount (Solo without an active
		// agent) still needs a card, or its AI use could never be charged.
		const hasPriceToDiscount =
			plan.monthlyPriceMicros > 0 || lineItems.length > 1;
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
			customerEmail,
			interval: input.interval,
			payAsYouGoMonthlyCapMicros,
			successUrl,
			cancelUrl,
			nowMs: checkoutNowMs,
		});
		const metadata = {
			organizationId,
			tier: input.tier,
			planVersionId: plan.id,
			stripeEnvironment,
			...(payAsYouGoMonthlyCapMicros !== null && {
				[STRIPE_PAYG_CAP_METADATA_KEY]: payAsYouGoMonthlyCapMicros,
			}),
		};
		const session = await stripe.checkout.sessions.create(
			{
				mode: "subscription",
				customer: customerId,
				customer_email: customerEmail,
				...checkoutBusinessTermsParams({
					hasExistingCustomer: customerId !== undefined,
				}),
				client_reference_id: organizationId,
				line_items: lineItems,
				allow_promotion_codes: true,
				// A promotion code that covers the whole amount needs no card.
				payment_method_collection: hasPriceToDiscount
					? "if_required"
					: "always",
				success_url: successUrl,
				cancel_url: cancelUrl,
				expires_at: expiresAt,
				metadata,
				// Every subscription event carries this copy, so whichever arrives
				// first can apply the choice.
				subscription_data: { metadata },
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

export const createTopUpCheckoutContract = os.createTopUpCheckout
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
		const inputSuccessUrl = requireOsReturnUrl(
			input.successUrl,
			env.OS_URL,
			"successUrl",
		);
		const inputCancelUrl = requireOsReturnUrl(
			input.cancelUrl,
			env.OS_URL,
			"cancelUrl",
		);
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
		const osUrl = await billingOsUrl(context);
		const successUrl =
			inputSuccessUrl ??
			buildBillingSettingsUrl({ osUrl, state: "topup-success" });
		const cancelUrl =
			inputCancelUrl ??
			buildBillingSettingsUrl({ osUrl, state: "topup-cancelled" });
		const nowMs = now.getTime();
		const bucket = Math.floor(nowMs / (30 * 60 * 1_000));
		const customerId =
			entitlement.account.stripeEnvironment === stripeEnvironment
				? (entitlement.account.stripeCustomerId ?? undefined)
				: undefined;
		const customerEmail = customerId
			? undefined
			: context.user?.email?.trim() || undefined;
		const idempotencyKey = await topUpCheckoutIdempotencyKey({
			organizationId,
			packVersionId: pack.id,
			priceId,
			stripeEnvironment,
			customerId,
			customerEmail,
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
				...(customerId
					? { customer: customerId }
					: { customer_creation: "always", customer_email: customerEmail }),
				...checkoutBusinessTermsParams({
					hasExistingCustomer: Boolean(customerId),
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

export const createPortalContract = os.createPortal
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
		const inputReturnUrl = requireOsReturnUrl(
			input.returnUrl,
			env.OS_URL,
			"returnUrl",
		);

		const stripeEnvironment = resolveStripeEnvironment(env);
		const stripeConfig = getStripeEnvironmentConfig(env, stripeEnvironment);
		const entitlement = await getBillingEntitlement(context.db, organizationId);
		if (
			!entitlement?.account.stripeCustomerId ||
			entitlement.account.stripeEnvironment !== stripeEnvironment
		) {
			throw baseErrorConstructors.CONFLICT({
				message: "No active subscription. Subscribe first.",
			});
		}

		const stripe = await getStripe(stripeConfig.secretKey);

		const portalSession = await stripe.billingPortal.sessions.create({
			customer: entitlement.account.stripeCustomerId,
			configuration: stripeConfig.portalConfigurationId,
			return_url:
				inputReturnUrl ??
				buildBillingSettingsUrl({ osUrl: await billingOsUrl(context) }),
		});

		return { portalUrl: portalSession.url, stripeEnvironment };
	});
