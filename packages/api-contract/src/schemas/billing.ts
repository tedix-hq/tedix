/**
 * Billing Zod Schemas
 * Validation schemas for Stripe checkout, portal, plans and billing status
 */

import * as z from "zod";
import {
	BillingAccountStatusSchema,
	BillingCreditsSchema,
	CreditCountSchema,
	CreditRefusalCodeSchema,
	PayAsYouGoMonthlyCapMicrosSchema,
} from "./billing-credits";

// =============================================================================
// BILLING SCHEMAS
// =============================================================================

/** The published reference rate a credit price was converted at (ECB: USD per 1 EUR). */
export const CreditFxRateSchema = z.object({
	microUsdPerEur: z.number().int().positive().max(10_000_000),
	source: z.url(),
	asOf: z.iso.date(),
});
export type CreditFxRate = z.infer<typeof CreditFxRateSchema>;

export const BillingIntervalSchema = z.enum(["month", "year"]);

export const StripeEnvironmentSchema = z.enum(["test", "live"]);
export type StripeEnvironment = z.infer<typeof StripeEnvironmentSchema>;

export const BillingPlanKeySchema = z.enum([
	"starter",
	"growth",
	"business",
	"solo",
	"startup",
	"agency",
	"enterprise",
	"group",
]);
export type BillingPlanKey = z.infer<typeof BillingPlanKeySchema>;

export const SelfServeCheckoutPlanSchema = z.enum([
	"solo",
	"startup",
	"agency",
]);

export const CheckoutInputSchema = z.object({
	tier: z.enum([
		"growth",
		"business",
		"enterprise",
		...SelfServeCheckoutPlanSchema.options,
	]),
	interval: BillingIntervalSchema.default("month"),
	payAsYouGoMonthlyCapMicros: PayAsYouGoMonthlyCapMicrosSchema.nullable()
		.optional()
		.describe(
			"Monthly EUR limit, in micros, for AI use charged on top of the plan. Pay-as-you-go turns on with this limit when the subscription starts; an existing higher limit stays. Null or omitted leaves pay-as-you-go as it is, so a plan without included credits then needs a credit pack or the organization's own keys to use AI. Ask the owner; never choose an amount for them.",
		),
	successUrl: z
		.string()
		.url()
		.optional()
		.describe(
			"Optional caller return URL; defaults to the canonical OS billing settings success state.",
		),
	cancelUrl: z
		.string()
		.url()
		.optional()
		.describe(
			"Optional caller return URL; defaults to the canonical OS billing settings cancellation state.",
		),
});

export const CheckoutResponseSchema = z.object({
	checkoutUrl: z.string().url(),
	sessionId: z.string(),
	stripeEnvironment: StripeEnvironmentSchema,
});

export const CheckoutPreviewInputSchema = CheckoutInputSchema.pick({
	tier: true,
	interval: true,
});

export const CheckoutPreviewSchema = z.object({
	planName: z.string(),
	currency: z.string(),
	dueTodayMinor: z
		.number()
		.int()
		.nonnegative()
		.describe(
			"What the Stripe payment page asks for today, in the currency's minor units, before any promotion code. Metered AI use is not included.",
		),
	lines: z.array(
		z.object({
			kind: z.enum(["plan", "builder_seat", "active_agent"]),
			quantity: z.number().int().positive(),
			amountMinor: z.number().int().nonnegative(),
		}),
	),
	activeAgents: z
		.array(z.string())
		.describe("Names of the active agents this payment covers."),
	payAsYouGo: z
		.boolean()
		.describe("The payment page also lists pay-as-you-go AI use."),
});
export type CheckoutPreview = z.infer<typeof CheckoutPreviewSchema>;

export const PortalResponseSchema = z.object({
	portalUrl: z.string().url(),
	stripeEnvironment: StripeEnvironmentSchema,
});

export const BillingServiceCreditSnapshotSchema = z.object({
	serviceKey: z.enum(["seo", "web_search"]),
	status: BillingAccountStatusSchema,
	planVersionId: z.string(),
	periodStart: z.string(),
	periodEnd: z.string(),
	usedCredits: z.number().int().nonnegative(),
	reservedCredits: z.number().int().nonnegative(),
	availableCredits: z.number().int().nonnegative(),
	enabled: z.boolean(),
	monthlyCreditLimit: z.number().int().nonnegative().nullable(),
	perTediMonthlyLimit: z.number().int().nonnegative().nullable(),
	monthlyProviderCostLimitMicros: z.number().int().nonnegative().nullable(),
	providerCostMicros: z.number().int().nonnegative(),
	reservedProviderCostMicros: z.number().int().nonnegative(),
});

export const SetBillingServiceCreditControlsInputSchema = z.object({
	serviceKey: z.literal("seo").default("seo"),
	enabled: z.boolean(),
	monthlyCreditLimit: z.number().int().nonnegative().nullable().optional(),
	perTediMonthlyLimit: z.number().int().nonnegative().nullable().optional(),
	monthlyProviderCostLimitMicros: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.optional(),
});

export const SetBillingServiceCreditControlsResponseSchema = z.object({
	snapshot: BillingServiceCreditSnapshotSchema,
});

const WorkstationCoverageGroupSchema = z
	.object({
		rowCount: z.number().int().nonnegative().safe(),
		leaseSeconds: z.number().int().nonnegative().safe(),
	})
	.strict();

/** Recorded lease-end observations, never an invoice or complete compute bill. */
export const WorkstationCostCoverageSchema = z
	.object({
		periodStart: z.iso.datetime(),
		periodEnd: z.iso.datetime(),
		observedAt: z.iso.datetime(),
		unit: z.literal("compute_seconds"),
		basis: z.literal("recorded_lease_end_wall_clock"),
		status: z.enum(["none", "partial", "recorded_rows_reconciled"]),
		knownAttributedCostMicros: z.number().int().nonnegative().safe().nullable(),
		total: WorkstationCoverageGroupSchema,
		reconciled: WorkstationCoverageGroupSchema,
		pending: WorkstationCoverageGroupSchema,
		unproven: WorkstationCoverageGroupSchema,
	})
	.strict()
	.superRefine((value, ctx) => {
		const groups = [value.reconciled, value.pending, value.unproven];
		const rows = groups.reduce((n, group) => n + group.rowCount, 0);
		const seconds = groups.reduce((n, group) => n + group.leaseSeconds, 0);
		const status =
			value.total.rowCount === 0
				? "none"
				: value.reconciled.rowCount === value.total.rowCount
					? "recorded_rows_reconciled"
					: "partial";
		if (
			Date.parse(value.periodStart) >= Date.parse(value.periodEnd) ||
			rows !== value.total.rowCount ||
			seconds !== value.total.leaseSeconds ||
			!Number.isSafeInteger(rows) ||
			!Number.isSafeInteger(seconds) ||
			value.status !== status ||
			(value.reconciled.rowCount === 0) !==
				(value.knownAttributedCostMicros === null) ||
			groups.some((group) => group.rowCount === 0 && group.leaseSeconds !== 0)
		) {
			ctx.addIssue({
				code: "custom",
				message: "Inconsistent recorded workstation cost coverage",
			});
		}
	});

// =============================================================================
// PLANS (1 credit = EUR 0.01)
// =============================================================================

export const BillingPlanSchema = z.object({
	key: BillingPlanKeySchema,
	name: z.string(),
	priceMicros: z.number().int().nonnegative(),
	currency: z.literal("eur"),
	includedCredits: CreditCountSchema,
});
export type BillingPlan = z.infer<typeof BillingPlanSchema>;

/** The plans on sale, in the order the Billing screen shows them. */
export const BILLING_CATALOG_PLAN_KEYS = [
	"solo",
	"startup",
	"agency",
	"enterprise",
	"group",
] as const satisfies readonly BillingPlanKey[];

const PriceMicrosSchema = z.number().int().nonnegative().safe();
const SeatCountSchema = z.number().int().nonnegative().safe();

/**
 * Per-plan prices stored on the plan version as `metadata.pricing`. The
 * organization fee is the plan version's monthly price. Only builders (people
 * who build agents and workflows) take a paid seat; approvers and viewers are
 * free. An active agent is a tedi or registered external agent with at least
 * one run or tool call in the month.
 */
export const BillingPlanPricingMetadataSchema = z.strictObject({
	/** Group only: each organization in the group, on top of the group fee. */
	perOrganizationMicros: PriceMicrosSchema.nullable(),
	builderSeatMicros: PriceMicrosSchema,
	includedBuilderSeats: SeatCountSchema,
	maxBuilderSeats: SeatCountSchema.nullable(),
	activeAgentMicros: PriceMicrosSchema,
	/** A lower price for each active agent above `aboveAgents`. */
	activeAgentVolume: z
		.strictObject({
			aboveAgents: SeatCountSchema,
			micros: PriceMicrosSchema,
		})
		.nullable(),
	maxActiveAgents: SeatCountSchema.nullable(),
	freeRoles: z.array(z.enum(["approver", "viewer"])).min(1),
});

export const BillingCatalogPlanSchema = BillingPlanSchema.extend({
	/** Whether an owner can turn on pay-as-you-go on this plan. */
	allowOverage: z.boolean(),
	pricing: BillingPlanPricingMetadataSchema.extend({
		organizationFeeMicros: PriceMicrosSchema,
	}),
});
export type BillingCatalogPlan = z.infer<typeof BillingCatalogPlanSchema>;

export const BillingUsageWindowSchema = z.enum(["month", "30d", "7d"]);
export type BillingUsageWindow = z.infer<typeof BillingUsageWindowSchema>;

export const BillingDailyUsageSchema = z.array(
	z.object({
		day: z.string(),
		aiPercent: z.number().nonnegative(),
		toolRunPercent: z.number().nonnegative(),
		toolPercent: z.number().nonnegative(),
		aiCredits: z.number().int().nonnegative(),
		toolRunCredits: z.number().int().nonnegative(),
		toolCredits: z.number().int().nonnegative(),
	}),
);
export type BillingDailyUsage = z.infer<typeof BillingDailyUsageSchema>;

const BillingOverviewFieldsSchema = z.object({
	stripeEnvironment: StripeEnvironmentSchema,
	account: z.object({
		status: BillingAccountStatusSchema,
		billingMode: z.enum(["trial", "stripe", "invoice", "internal"]),
		hasIncludedCreditsOverride: z.boolean().optional(),
		hasPaidPlan: z.boolean().optional(),
		periodStart: z.string(),
		periodEnd: z.string(),
		accessEndsAt: z
			.string()
			.nullable()
			.optional()
			.describe(
				"When a plan that is set to end stops covering work; null when it renews",
			),
		hasStripeCustomer: z
			.boolean()
			.describe(
				"True when a Stripe customer exists, so invoices and the billing portal are available",
			),
	}),
	plan: BillingPlanSchema,
	/** Active human builders. Optional for clients talking to an older API. */
	builderCount: SeatCountSchema.optional(),
	/** Active managed agents billed this period at the plan's per-agent price. */
	agents: z.object({
		activeCount: z.number().int().nonnegative(),
		unitPriceMicros: z.number().int().nonnegative(),
		amountMicros: z.number().int().nonnegative(),
		currency: z.literal("eur"),
		items: z.array(
			z.object({
				kind: z.enum(["tedi", "external_agent"]),
				id: z.string(),
				name: z.string(),
				lastActivityAt: z.string(),
			}),
		),
	}),
	credits: BillingCreditsSchema,
	admission: z.object({
		available: z.boolean(),
		blockingReason: CreditRefusalCodeSchema.nullable().describe(
			"Null when the pool can admit a typical AI call now",
		),
		unblockAction: z.enum(["none", "top_up", "upgrade", "manage_payment"]),
	}),
	workstationCostCoverage: WorkstationCostCoverageSchema,
});
export const BillingOverviewSchema = BillingOverviewFieldsSchema.superRefine(
	(value, ctx) => {
		if (
			Date.parse(value.workstationCostCoverage.periodStart) !==
				Date.parse(value.account.periodStart) ||
			Date.parse(value.workstationCostCoverage.periodEnd) !==
				Date.parse(value.account.periodEnd)
		)
			ctx.addIssue({
				code: "custom",
				path: ["workstationCostCoverage"],
				message: "Workstation coverage must use the canonical billing period",
			});
	},
);
export type BillingOverview = z.infer<typeof BillingOverviewSchema>;
