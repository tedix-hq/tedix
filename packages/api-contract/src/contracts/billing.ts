import { BillingCreditRunsSchema } from "../schemas/billing-credit-runs";
import {
	WeeklyUsageInputSchema,
	WeeklyUsageSchema,
} from "../schemas/billing-weekly-usage";
import {
	RecordProviderCostEvidenceInputSchema,
	RecordProviderCostEvidenceResponseSchema,
} from "../schemas/provider-cost-evidence";
import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Billing Contract for oRPC
 * Stripe checkout, portal, plan catalog, and canonical billing overview
 */

import { oc } from "@orpc/contract";
import {
	AssignInternalPlanInputSchema,
	AssignInternalPlanResponseSchema,
	EndInternalPlanInputSchema,
	EndInternalPlanResponseSchema,
} from "../schemas/internal-plan";
import * as z from "zod";
import {
	ListProviderModelRatesInputSchema,
	ProviderModelRateSchema,
	PublishProviderModelRateInputSchema,
} from "../schemas/provider-model-pricing";
import { baseErrors } from "../errors";
import {
	BillingDailyUsageSchema,
	BillingUsageWindowSchema,
	BillingOverviewSchema,
	BillingCatalogPlanSchema,
	CheckoutInputSchema,
	CheckoutPreviewInputSchema,
	CheckoutPreviewSchema,
	CheckoutResponseSchema,
	PortalResponseSchema,
	SetBillingServiceCreditControlsInputSchema,
	SetBillingServiceCreditControlsResponseSchema,
} from "../schemas/billing";
import {
	AgentUsagePeriodSchema,
	AgentUsageSchema,
	AgentUsageUnpricedCursorSchema,
	CloudflareUsageSchema,
} from "../schemas/billing-agent-usage";
import { UsageLimitsSchema } from "../schemas/billing-usage-limits";
import {
	BillingInvoicePageSchema,
	BillingPaymentDetailsSchema,
	BillingTopUpPurchaseSchema,
	BillingCreditsSchema,
	CreditAllowanceSchema,
	BillingTopUpPackSchema,
	CreateTopUpCheckoutInputSchema,
	GrantTopUpCreditsInputSchema,
	GrantTopUpCreditsResponseSchema,
	SetAccountCreditsInputSchema,
	SetAccountCreditsResponseSchema,
	SetCreditCapsInputSchema,
	SetPayAsYouGoInputSchema,
	ResetCreditUsageInputSchema,
	GrantUsageResetInputSchema,
	ListUsageResetsInputSchema,
	UsageResetsSchema,
	UseUsageResetInputSchema,
	UseUsageResetResponseSchema,
	TopUpMemberCreditsInputSchema,
} from "../schemas/billing-credits";
import {
	FiniteExecutionRevocationInputSchema,
	FiniteExecutionRevocationSchema,
	HistoricalExposureListInputSchema,
	HistoricalExposureSetSchema,
	HistoricalFreshDecisionInputSchema,
	HistoricalFreshRevocationInputSchema,
	HistoricalFreshDecisionSchema,
} from "../schemas/billing-historical-exposure";
import {
	ProviderReconciliationInputSchema,
	ProviderReconciliationResponseSchema,
	RecordVoiceProviderUsageInputSchema,
	RecordVoiceProviderUsageResponseSchema,
	CloudflareCostsInputSchema,
	CloudflareCostsResponseSchema,
	PlatformCostMarginInputSchema,
	PlatformCostMarginResponseSchema,
} from "../schemas/billing-provider-costs";

// =============================================================================
// Contract
// =============================================================================

export const billingContract = oc
	.route({ tags: ["billing"], prefix: "/billing" })
	.errors(baseErrors)
	.router({
		getCloudflareCosts: oc
			.route({
				method: "GET",
				path: "/cloudflare-costs",

				description:
					"Platform billing authority: Cloudflare service costs from the start of the selected month through the selected UTC day, in USD micros.",
				mcp: { audience: "platform" },
			})
			.input(CloudflareCostsInputSchema)
			.output(CloudflareCostsResponseSchema),
		getPlatformCostMargin: oc
			.route({
				method: "GET",
				path: "/platform-cost-margin",

				description:
					"Platform billing authority: Cloudflare cost per product per day next to list-price revenue and margin per meter for the window. Never customer-facing.",
				mcp: { audience: "platform" },
			})
			.input(PlatformCostMarginInputSchema)
			.output(PlatformCostMarginResponseSchema),
		assignInternalPlan: oc
			.route({
				method: "POST",
				path: "/internal-plan",

				summary: "Assign a complimentary internal plan",
				description:
					"Platform billing authority: atomically assign an active internal plan and its organization features, with an immutable idempotent audit receipt. With endsAt, spending stops at that time and the next billing run, every 15 minutes, puts back the exact previous plan, status, period, credits and features; a Stripe subscription started meanwhile stays. Refuses Stripe-linked accounts, in-flight reservations and a second plan while one with an end date is running; never calls Stripe.",
				mcp: { audience: "platform", metered: false },
			})
			.input(AssignInternalPlanInputSchema)
			.output(AssignInternalPlanResponseSchema),
		endInternalPlan: oc
			.route({
				method: "POST",
				path: "/internal-plan/end",

				summary: "End an assigned internal plan early",
				description:
					"Platform billing authority: end a plan assigned with endsAt before that time and put back the exact previous plan, status, period, credits and features, with an audit receipt. A trial that ended meanwhile comes back ended. Repeating the call changes nothing. Refuses an organization that subscribed through Stripe and in-flight reservations; never calls Stripe.",
				mcp: { audience: "platform", metered: false },
			})
			.input(EndInternalPlanInputSchema)
			.output(EndInternalPlanResponseSchema),
		listHistoricalExposures: oc
			.route({
				method: "GET",
				path: "/historical-exposures",

				description:
					"Human owner/admin: inspect the recorded physical-object exposure set under canonical root custody; no complete graph or provider coverage claim.",
				mcp: { endpointScope: true, scope: "mcp:settings.admin" },
			})
			.input(HistoricalExposureListInputSchema)
			.output(HistoricalExposureSetSchema),
		revokeHistoricalFreshExecution: oc
			.route({
				method: "POST",
				path: "/historical-fresh-execution/revoke",

				description:
					"Human owner/admin: append explicit finite permission revocation. No renewal, refund, historical settlement or cancellation of already outstanding finite sends.",
				mcp: { endpointScope: true, scope: "mcp:settings.admin" },
			})
			.input(FiniteExecutionRevocationInputSchema)
			.output(FiniteExecutionRevocationSchema),
		recordHistoricalFreshDecision: oc
			.route({
				method: "POST",
				path: "/historical-fresh-decisions",

				description:
					"Human owner/admin bookkeeping within existing funding: pins UNKNOWN exposure and finite fresh scope; does not activate or permit provider execution.",
				mcp: { endpointScope: true, scope: "mcp:settings.admin" },
			})
			.input(HistoricalFreshDecisionInputSchema)
			.output(HistoricalFreshDecisionSchema),
		revokeHistoricalFreshDecision: oc
			.route({
				method: "POST",
				path: "/historical-fresh-decisions/revoke",

				description:
					"Human owner/admin: append revocation; retries never renew or reactivate a decision.",
				mcp: { endpointScope: true, scope: "mcp:settings.admin" },
			})
			.input(HistoricalFreshRevocationInputSchema)
			.output(HistoricalFreshDecisionSchema),
		listProviderModelRates: oc
			.route({
				method: "GET",
				path: "/provider-model-rates",

				summary: "List provider model rate versions",
				description:
					"Platform billing authority: list immutable provider cost evidence versions, including superseded history.",
				mcp: { audience: "platform" },
			})
			.input(ListProviderModelRatesInputSchema)
			.output(z.object({ rates: z.array(ProviderModelRateSchema) })),
		publishProviderModelRate: oc
			.route({
				method: "POST",
				path: "/provider-model-rates",

				summary: "Publish provider model rate version",
				description:
					"Platform billing authority: publish a future provider rate or an explicit exact-interval correction with reviewed evidence; never changes customer tariffs or existing usage.",
				mcp: { audience: "platform" },
			})
			.input(PublishProviderModelRateInputSchema)
			.output(ProviderModelRateSchema),
		/**
		 * Create a Stripe Checkout session for subscription
		 * Redirects user to Stripe-hosted checkout page
		 */
		createCheckout: oc
			.route({
				tags: ["REST"],
				method: "POST",
				path: "/checkout",
				summary: "Create a subscription checkout session",
				description:
					"Create an idempotent Stripe-hosted Checkout session for the authenticated organization and selected plan and billing interval.",
				mcp: { endpointScope: true, scope: "mcp:settings.admin" },
			})
			.input(CheckoutInputSchema)
			.output(CheckoutResponseSchema),

		previewCheckout: oc
			.route({
				method: "POST",
				path: "/checkout/preview",
				summary: "Show what a plan costs today",
				description:
					"Before create_checkout: the amount the Stripe payment page will ask for today for this organization and plan, with what it is for (plan fee, builder seats, active agents by name). Uses the same Stripe prices and quantities as create_checkout. Opens no payment page and changes nothing.",
				mcp: {
					endpointScope: true,
					scope: "mcp:settings.admin",
					metered: false,
				},
			})
			.input(CheckoutPreviewInputSchema)
			.output(CheckoutPreviewSchema),

		createTopUpCheckout: oc
			.route({
				tags: ["REST"],
				method: "POST",
				path: "/top-ups/checkout",
				summary: "Buy a credit top-up",
				description:
					"Create an idempotent one-time Stripe Checkout session for a Tedix credit top-up pack. Top-up credits stay valid for 12 months and are spent after the month's included credits.",
				mcp: {
					endpointScope: true,
					scope: "mcp:settings.admin",
					metered: false,
				},
			})
			.input(CreateTopUpCheckoutInputSchema)
			.output(CheckoutResponseSchema),

		/**
		 * Create a Stripe Customer Portal session
		 * Allows user to manage subscription, update payment method, cancel
		 */
		createPortal: oc
			.route({
				tags: ["REST"],
				method: "POST",
				path: "/portal",
				summary: "Create a billing portal session",
				description:
					"Create a Stripe-hosted Customer Portal session for the authenticated organization to manage its subscription and payment details.",
				mcp: { endpointScope: true, scope: "mcp:settings.admin" },
			})
			.input(
				z.object({
					returnUrl: z.string().url().optional(),
				}),
			)
			.output(PortalResponseSchema),

		listPlans: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/plans",
				summary: "List available billing plans",
				description:
					"List the Solo, Startup, Agency, Enterprise and Group plans with the monthly organization fee, the builder seat price and the active-agent price. Approvers and viewers are free. Included Tedix credits are shown in credits (1 credit = EUR 0.01).",
				mcp: { endpointScope: true, scope: "mcp:billing.read" },
			})
			.output(z.array(BillingCatalogPlanSchema)),

		listTopUpPacks: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/top-ups",
				summary: "List credit top-up packs",
				description:
					"List the one-time Tedix credit top-up packs on sale. Each pack stays valid for 12 months.",
				mcp: { endpointScope: true, scope: "mcp:billing.read" },
			})
			.output(z.array(BillingTopUpPackSchema)),

		getOverview: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/overview",
				summary: "Get the billing overview",
				description:
					"Return the organization's plan, Tedix credits used and remaining this month, top-up credits, pay-as-you-go state, credit spend and consumption by tedi and member (credits.tedis and credits.members, this billing period), and the 80% and 100% notices. The pool balance is what is left, not what was spent. For spend over the last 24 hours, 7, 30 or 90 days by harness and model, call get_agent_usage. Tedis are refused, because other people can read their answers: link Usage (/usage) instead.",
				mcp: { endpointScope: true, scope: "mcp:billing.read", metered: false },
			})
			.output(BillingOverviewSchema),

		getMyCredits: oc
			.route({
				method: "GET",
				path: "/my-credits",
				summary: "Get my monthly credit cap",
				description:
					"Any organization member: return the signed-in member's own credits used this billing period, their monthly cap with any top-ups, the credits left under it, and when the period ends (periodEnd). On an active plan the cap renews then; when accountStatus is trial, the trial ends and nothing renews. The cap is null when the member has no cap. organizationTooLow warns that a typical Tedix-funded reply may not fit; organizationCreditsExhausted distinguishes a zero balance. The organization's figures are never shown.",
				mcp: { endpointScope: true, scope: "mcp:apps.read" },
			})
			.output(CreditAllowanceSchema),

		getCreditRuns: oc
			.route({
				method: "GET",
				path: "/credit-runs",
				summary: "Get the runs behind pending and recent credit charges",
				description:
					"Runs whose Tedix credits are still an estimate, and runs charged in the last 48 hours with the estimated and the charged credits, newest first. Each names its task, tedi or person and its time. An organization owner gets every run; any other member gets only their own. An estimate that was never recorded is null. Agents and tedis are refused, because other people can read their answers: link Usage (/usage) instead.",
				mcp: { endpointScope: true, scope: "mcp:apps.read" },
			})
			.output(BillingCreditRunsSchema),

		getTediCredits: oc
			.route({
				method: "GET",
				path: "/tedis/{tediId}/credits",
				summary: "Get a tedi's monthly credit cap",
				description:
					"Return one tedi's credits used this billing period, its monthly cap, the credits left under it, and when the period ends (periodEnd). On an active plan the cap renews then; when accountStatus is trial, the trial ends and nothing renews. The cap is null when the tedi has no cap. Tedis are refused, because other people can read their answers: link Usage (/usage) instead.",
				mcp: { endpointScope: true, scope: "mcp:billing.read" },
			})
			.input(z.object({ tediId: z.string().min(1).max(255) }))
			.output(CreditAllowanceSchema),

		getDailyUsage: oc
			.route({
				method: "GET",
				path: "/daily-usage",
				summary: "Get daily credit use",
				description:
					"Return the Tedix credits used each day by AI, tool runs and tools, and each day's share of the monthly credit allowance, for this month or the last 7 or 30 days: a daily credit consumption trend. When the organization has no credit allowance the shares are 0; read the credits instead.",
				mcp: { endpointScope: true, scope: "mcp:billing.read" },
			})
			.input(z.object({ window: BillingUsageWindowSchema }))
			.output(BillingDailyUsageSchema),

		getWeeklyUsage: oc
			.route({
				method: "GET",
				path: "/weekly-usage",
				summary: "Get what a week's credits paid for",
				description:
					"One Monday-to-Sunday UTC week of recorded Tedix credit use, by person, tedi and project, with the finished tasks, files and replies it led to, the three most expensive runs, and the runs that failed or were stopped. A person with billing access gets the organization; any other member gets only their own use. Nothing is estimated. Agents and tedis are refused, because other people can read their answers: link Usage (/usage) instead.",
				mcp: { endpointScope: true, scope: "mcp:apps.read" },
			})
			.input(WeeklyUsageInputSchema)
			.output(WeeklyUsageSchema),

		getAgentUsage: oc
			.route({
				method: "GET",
				path: "/agent-usage",
				summary: "Get agent run costs, tokens, plan readings and budget alerts",
				description:
					'Agent run costs and usage for period "24h", "7d", "30d" or "90d". Use _fields ["from", "to", "summary"] for totals by harness, model and UTC bucket (hourly for 24h). Tokens are input + output; cached tokens are part of input. costUsd is estimated USD from priced runs. unpriced gives up to 50 runs with a reason per run; pass unpricedNextCursor as unpricedCursor with the same period for the next page. groups gives reason counts across the whole period. metered_rate uses provider rates; subscription_share uses observed quota; subscription_estimate uses a recorded plan estimate; provider_receipt uses attributed provider calls; no_agent_turn costs zero because execution never started. credits are metered Tedix credits, creditsUsd their USD value, and estimatedUsd the combined usage estimate. For billed tedi rows, call billing.get_billing_overview and label credits.tedis with account.periodStart and account.periodEnd. For how much of a plan or subscription limit is used and when it resets, call get_usage_limits instead. Link Settings → Usage (/usage). Tedis are refused, because other people can read their answers.',
				mcp: { endpointScope: true, scope: "mcp:billing.read" },
			})
			.input(
				z.object({
					period: AgentUsagePeriodSchema,
					unpricedCursor: AgentUsageUnpricedCursorSchema.optional(),
				}),
			)
			.output(AgentUsageSchema),

		getCloudflareUsage: oc
			.route({
				method: "GET",
				path: "/cloudflare-usage",
				summary: "Get what Cloudflare billed Tedix",
				description:
					'Platform operators: return the Cloudflare part of the Usage page for period "24h", "7d", "30d" or "90d": billed cost per day and product, startup credits left, and Workers AI cost against the Tedix credits charged. cloudflare is null for everyone else. Tedis are refused, because other people can read their answers: link Usage (/usage) instead.',
				mcp: { audience: "platform" },
			})
			.input(z.object({ period: AgentUsagePeriodSchema }))
			.output(CloudflareUsageSchema),

		getUsageLimits: oc
			.route({
				method: "GET",
				path: "/usage-limits",
				summary: "Get subscription and plan limits",
				description:
					"The plan rows of Usage > Limits: for each subscription or plan the organization's agents use (such as Codex or Claude) and for Tedix credits, the share of each allowance window used (usedPercent), when it resets (resetAt), any credits left, and when it was last read (observedAt; null means no reading). Computers report the same subscription separately, so for rows about one subscription use the newest observedAt and never add them up. providerCredits lists prepaid provider credit balances. Takes no arguments and reads the latest readings only, so use it instead of get_agent_usage to answer how much of a limit is used or left. This is the only source for these figures: do not run commands on a computer for them. If billing access is missing, say so and stop. Tedis are refused, because other people can read their answers: link Usage (/usage) instead.",
				mcp: { endpointScope: true, scope: "mcp:billing.read", metered: false },
			})
			.output(UsageLimitsSchema),

		listTopUpPurchases: oc
			.route({
				method: "GET",
				path: "/top-up-purchases",
				summary: "List purchased credit packs",
				mcp: { endpointScope: true, scope: "mcp:settings.admin" },
			})
			.output(z.array(BillingTopUpPurchaseSchema)),

		getPaymentDetails: oc
			.route({
				method: "GET",
				path: "/payment-details",
				summary: "Get billing email and payment method",
				mcp: { endpointScope: true, scope: "mcp:settings.admin" },
			})
			.output(BillingPaymentDetailsSchema),

		listInvoices: oc
			.route({
				method: "GET",
				path: "/invoices",
				summary: "List finalized invoices",
				mcp: { endpointScope: true, scope: "mcp:settings.admin" },
			})
			.input(z.strictObject({ cursor: z.string().min(1).max(255).optional() }))
			.output(BillingInvoicePageSchema),

		setCreditCaps: oc
			.route({
				method: "PUT",
				path: "/credit-caps",
				summary: "Set monthly credit caps",
				description:
					"Organization owner/admin: set or clear a monthly credit cap for individual tedis and members, or a default cap for members without an explicit cap. A cap only narrows what one tedi or member may use from the organization's credits; null removes it.",
				mcp: {
					writeRisk: "high",
					endpointScope: true,
					scope: "mcp:settings.admin",
				},
			})
			.input(SetCreditCapsInputSchema)
			.output(BillingCreditsSchema),

		topUpMember: oc
			.route({
				method: "POST",
				path: "/member-top-ups",
				summary: "Top up a member's monthly cap",
				description:
					"Organization owner/admin: grant one member extra credits for the rest of the current billing period, on top of their cap. Each grant is recorded with who made it.",
				mcp: {
					writeRisk: "high",
					tool: "increase_member_credit_cap",
					renameFrom: "top_up_member",
					endpointScope: true,
					scope: "mcp:settings.admin",
				},
			})
			.input(TopUpMemberCreditsInputSchema)
			.output(BillingCreditsSchema),

		resetCreditUsage: oc
			.route({
				method: "POST",
				path: "/usage-resets",
				summary: "Reset credit usage this period",
				description:
					"Organization owner/admin: reset one tedi's or one member's credit usage for the current billing period to zero, so its monthly cap counts from zero again and a tedi or member stopped by its cap can run right away; the organization's used and remaining credits stay the same. To lift an organization stopped at its monthly credit limit, use use_usage_reset. Each reset is written to the audit log with the usage it cleared.",
				mcp: {
					writeRisk: "high",
					endpointScope: true,
					scope: "mcp:settings.admin",
				},
			})
			.input(ResetCreditUsageInputSchema)
			.output(BillingCreditsSchema),

		grantUsageReset: oc
			.route({
				method: "POST",
				path: "/usage-reset-grants",
				summary: "Grant a usage reset",
				description:
					"Tedix platform admins only: give an organization one usage reset that expires at expiresAt. The organization's owners and admins see it under Billing → Limit resets and can use it before it expires to restore the month's included credits. Resets are never used automatically. Call once per reset; pass the same idempotencyKey when retrying so a retry grants no second reset.",
				mcp: { writeRisk: "high", audience: "platform", metered: false },
			})
			.input(GrantUsageResetInputSchema)
			.output(UsageResetsSchema),

		listUsageResets: oc
			.route({
				method: "GET",
				path: "/usage-reset-grants",
				summary: "List usage resets",
				description:
					"The organization's usage resets: available resets with their expiry dates, and history (reset received, used or expired) from the past 30 days. Platform admins can pass organizationId to read another organization's resets.",
				mcp: { endpointScope: true, scope: "mcp:billing.read", metered: false },
			})
			.input(ListUsageResetsInputSchema)
			.output(UsageResetsSchema),

		useUsageReset: oc
			.route({
				method: "POST",
				path: "/usage-reset-grants/use",
				summary: "Use a usage reset",
				description:
					"Organization owner/admin: use the organization's oldest available usage reset. It resets the whole organization's usage this period (organization, every tedi and every member), so an organization stopped at its monthly credit limit can run its next call right away. It restores the plan's included credits only: purchased top-ups already used stay used and pay-as-you-go spend stays counted against its cap. Refused when no unexpired reset is available. Written to the audit log with the usage it cleared.",
				mcp: {
					writeRisk: "high",
					endpointScope: true,
					scope: "mcp:settings.admin",
					metered: false,
				},
			})
			.input(UseUsageResetInputSchema)
			.output(UseUsageResetResponseSchema),

		setPayAsYouGo: oc
			.route({
				method: "PUT",
				path: "/pay-as-you-go",
				summary: "Set pay-as-you-go",
				description:
					"Organization owner: keep work running past the month's credits at EUR 0.01 per credit, up to a monthly EUR cap, or turn it off so usage stops at the limit.",
				mcp: {
					writeRisk: "high",
					endpointScope: true,
					scope: "mcp:settings.admin",
					metered: false,
				},
			})
			.input(SetPayAsYouGoInputSchema)
			.output(BillingCreditsSchema),

		setAccountCredits: oc
			.route({
				method: "PUT",
				path: "/account-credits",

				summary: "Set an organization's included credits",
				description:
					"Tedix operator only: set or clear an organization's monthly included credits (null uses the plan value). Bumps the entitlement version and writes an audit record.",
				mcp: { writeRisk: "high", audience: "platform", metered: false },
			})
			.input(SetAccountCreditsInputSchema)
			.output(SetAccountCreditsResponseSchema),

		recordVoiceProviderUsage: oc
			.route({
				method: "POST",
				path: "/provider-usage/voice",

				summary: "Record voice provider usage",
				description:
					"Service-authenticated ledger path for Gateway-blind speech-to-text or text-to-speech provider units and their estimated provider cost.",
				mcp: { audience: "platform" },
			})
			.input(RecordVoiceProviderUsageInputSchema)
			.output(RecordVoiceProviderUsageResponseSchema),

		/** Platform-admin idempotent top-up credit grant. */
		grantTopUpCredits: oc
			.route({
				method: "POST",
				path: "/top-ups/grant",

				summary: "Grant top-up credits",
				description:
					"Platform billing authority: add idempotent top-up credits to an organization, valid for 12 months.",
				mcp: { writeRisk: "high", audience: "platform", metered: false },
			})
			.input(GrantTopUpCreditsInputSchema)
			.output(GrantTopUpCreditsResponseSchema),

		/** Platform-admin correction of a wrong billing-period window. */
		correctBillingPeriod: oc
			.route({
				method: "POST",
				path: "/billing-period/correct",

				summary: "Correct a billing account period",
				description:
					"Platform billing authority: move a billing account onto a correct period window. rollBillingPeriods already advances a CLOSED window by one month; this is for a window that is WRONG — an account whose period spans a year carries one monthly allowance across it and the roll cannot reach it. Moves the window only: not the plan, status, mode, or any balance, and never earlier than the current periodStart. RESETS ALLOWANCE ACCOUNTING: usage metered against the old window is detached and the included allowance reads as untouched again, which is normally the point of correcting a stretched window. Charges are unaffected, and the detached totals are recorded in the account's lastPeriodCorrection metadata.",
				mcp: { writeRisk: "high", audience: "platform", metered: false },
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					periodStart: z.iso.datetime(),
					periodEnd: z.iso.datetime(),
					reason: z.string().trim().min(1).max(500),
				}),
			)
			.output(
				z.object({
					organizationId: z.string(),
					periodStart: z.string(),
					periodEnd: z.string(),
					entitlementVersion: z.number().int(),
				}),
			),

		/** Organization owner/admin lower ceilings and kill switch. */
		setServiceCreditControls: oc
			.route({
				method: "PUT",
				path: "/service-credits/controls",
				summary: "Set service-credit controls",
				description:
					"Enable or disable the authenticated organization's SEO service credits and set optional monthly, per-tedi, and provider-cost ceilings.",
				mcp: {
					writeRisk: "high",
					endpointScope: true,
					scope: "mcp:settings.admin",
				},
			})
			.input(SetBillingServiceCreditControlsInputSchema)
			.output(SetBillingServiceCreditControlsResponseSchema),

		/** Platform-admin provider invoice/export reconciliation. */
		recordProviderCostEvidence: oc
			.route({
				method: "POST",
				path: "/provider-cost-evidence",

				summary: "Record reviewed provider cost evidence",
				description:
					"Platform billing authority with separately admitted external financial authority: validate or append immutable provider estimates without customer charges.",
				mcp: { audience: "platform" },
			})
			.input(RecordProviderCostEvidenceInputSchema)
			.output(RecordProviderCostEvidenceResponseSchema),

		recordProviderReconciliation: oc
			.route({
				method: "POST",
				path: "/provider-reconciliation",

				summary: "Record provider reconciliation",
				description:
					"Platform billing authority: compare provider-reported cost evidence with the internal usage ledger for a time window and record the reconciliation result.",
				mcp: { audience: "platform" },
			})
			.input(ProviderReconciliationInputSchema)
			.output(ProviderReconciliationResponseSchema),
	});
