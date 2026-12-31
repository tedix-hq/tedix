/**
 * Tedix credit schemas (1 credit = EUR 0.01): the credit pool, member and
 * tedi caps, top-ups, usage resets, pay-as-you-go and operator grants.
 */

import * as z from "zod";

export const BillingAccountStatusSchema = z.enum([
	"trial",
	"active",
	"past_due",
	"cancelled",
	"suspended",
]);

export const CreditCountSchema = z.number().int().nonnegative().safe();
/** Ceiling for one pay-as-you-go monthly cap: EUR 1,000,000. */
export const PAY_AS_YOU_GO_MONTHLY_CAP_MAX_MICROS = 1_000_000_000_000;
export const PayAsYouGoMonthlyCapMicrosSchema = z
	.number()
	.int()
	.positive()
	.max(PAY_AS_YOU_GO_MONTHLY_CAP_MAX_MICROS);

export const BillingTopUpPurchaseSchema = z.object({
	id: z.string(),
	credits: CreditCountSchema,
	purchasedAt: z.string(),
	expiresAt: z.string(),
});

export const BillingPaymentDetailsSchema = z.object({
	email: z.string().nullable(),
	method: z.string().nullable(),
});

export const BillingInvoicePageSchema = z.object({
	invoices: z.array(
		z.object({
			id: z.string(),
			number: z.string().nullable(),
			issuedAt: z.string(),
			amountMinor: z.number().int(),
			currency: z.string(),
			url: z.string().url().nullable(),
		}),
	),
	nextCursor: z.string().nullable(),
});

export const BillingTopUpPackSchema = z.object({
	packKey: z.string().min(1).max(100),
	credits: z.number().int().positive(),
	priceMicros: z.number().int().positive(),
	currency: z.literal("eur"),
	validMonths: z.literal(12),
});
export type BillingTopUpPack = z.infer<typeof BillingTopUpPackSchema>;

export const CreditNoticeSchema = z.object({
	threshold: z.union([z.literal(80), z.literal(100)]),
	reachedAt: z.string(),
});

/** One admin top-up granted to a member this period. */
export const MemberCreditTopUpSchema = z.object({
	credits: CreditCountSchema,
	grantedBy: z.string(),
	reason: z.string().nullable(),
	createdAt: z.string(),
});

/** One plan usage meter: included allowance, used units, credits charged. */
export const BillingMeterSchema = z.object({
	id: z.enum(["tool_runs", "background_work", "storage"]),
	name: z.string(),
	unit: z.enum(["runs", "starts", "bytes"]),
	included: CreditCountSchema,
	used: CreditCountSchema,
	chargedCredits: CreditCountSchema,
});
export type BillingMeter = z.infer<typeof BillingMeterSchema>;

export const BillingCreditsSchema = z.object({
	periodStart: z.string(),
	periodEnd: z.string(),
	/** Plan value or the operator-set override for this organization. */
	includedCredits: CreditCountSchema,
	/** This period, all sources. */
	usedCredits: CreditCountSchema,
	/** Portion of usedCredits still awaiting provider settlement. */
	estimatedAiCredits: CreditCountSchema.optional(),
	/** Omitted for other callers; null when the wallet detail could not be read. */
	pendingAiEstimates: z
		.object({
			items: z.array(
				z.object({
					credits: CreditCountSchema,
					reportedAt: z.iso.datetime(),
					workItemId: z.string().nullable(),
				}),
			),
			hasMore: z.boolean(),
		})
		.nullable()
		.optional(),
	remainingIncludedCredits: CreditCountSchema,
	setAsideCredits: CreditCountSchema.default(0).describe(
		"Credits set aside for replies and other work in progress. They are still counted in remainingIncludedCredits, topUpCredits or pay-as-you-go room; what the work does not use comes back when it ends.",
	),
	replyCredits: CreditCountSchema.nullable()
		.default(null)
		.describe(
			"The fewest credits the latest chat reply needed to start; null before the first one. With fewer credits left, chat refuses new replies.",
		),
	/** Unexpired purchased or converted credits. */
	topUpCredits: CreditCountSchema,
	breakdown: z.object({
		ai: CreditCountSchema,
		toolRuns: CreditCountSchema,
		services: CreditCountSchema,
	}),
	/** Plan usage meters: included units, used units, credits charged. */
	meters: z.array(BillingMeterSchema),
	notices: z.array(CreditNoticeSchema),
	payAsYouGo: z.object({
		enabled: z.boolean(),
		monthlyCapMicros: z.number().int().nonnegative().nullable(),
		spentMicros: z.number().int().nonnegative(),
	}),
	tedis: z.array(
		z.object({
			tediId: z.string(),
			name: z.string(),
			usedCredits: CreditCountSchema,
			monthlyCapCredits: CreditCountSchema.nullable(),
		}),
	),
	/**
	 * Default monthly cap applied to members without an explicit cap row;
	 * null leaves uncapped members uncapped.
	 */
	defaultMemberCapCredits: CreditCountSchema.nullable(),
	members: z.array(
		z.object({
			userId: z.string(),
			name: z.string(),
			usedCredits: CreditCountSchema,
			/** The configured cap: the member's own or the default they use. */
			monthlyCapCredits: CreditCountSchema.nullable(),
			/** True when `monthlyCapCredits` comes from the default member cap. */
			usesDefaultCap: z.boolean(),
			/** Admin top-ups this period; the effective cap adds these. */
			topUpCredits: CreditCountSchema,
			topUps: z.array(MemberCreditTopUpSchema),
		}),
	),
});
export type BillingCredits = z.infer<typeof BillingCreditsSchema>;

/** A representative AI turn for billing guidance before an exact request exists. */
export const NOMINAL_TURN_CREDITS = 50;

/**
 * One member's or one tedi's own monthly allowance. Readable without
 * billing access: it shows only that subject's cap, never the organization's
 * pool.
 */
export const CreditAllowanceSchema = z.object({
	/** Decides what `periodEnd` means: a trial ends then and renews nothing. */
	accountStatus: BillingAccountStatusSchema,
	periodStart: z.string(),
	/** The end of the current billing period, when an active plan's cap renews. */
	periodEnd: z.string(),
	/** Credits used this period, including credits held by running work. */
	usedCredits: CreditCountSchema,
	/** The effective monthly cap with this period's top-ups; null when uncapped. */
	capCredits: CreditCountSchema.nullable(),
	/** Credits left under the cap; null when uncapped. */
	remainingCredits: CreditCountSchema.nullable(),
	/** Only on a member's own allowance; never exposes the pool's figures. */
	organizationTooLow: z
		.boolean()
		.optional()
		.describe(
			"True when the organization's Tedix credits may not cover a typical turn or the latest reply's needs. False when it has its own API key or Tedix credits are off.",
		),
	organizationCreditsExhausted: z
		.boolean()
		.optional()
		.describe(
			"True when the organization has spent all its Tedix credits, including any pay-as-you-go allowance. Shares the same exceptions as organizationTooLow.",
		),
});
export type CreditAllowance = z.infer<typeof CreditAllowanceSchema>;

/** OS app showing the signed-in member's cap, or one tedi's with `config.tediId`. */
export const CREDIT_ALLOWANCE_ENTRY = "tedix:app/credit-allowance";

export const CreditRefusalCodeSchema = z.enum([
	"billing_not_configured",
	"subscription_inactive",
	"billing_period_inactive",
	"monthly_credit_limit_reached",
	"tedi_monthly_credit_cap_reached",
	"member_monthly_credit_cap_reached",
]);
export type CreditRefusalCode = z.infer<typeof CreditRefusalCodeSchema>;

export const CreateTopUpCheckoutInputSchema = z.object({
	packKey: z.string().min(1).max(100),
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

const CreditCapInputSchema = CreditCountSchema.max(1_000_000_000).nullable();

export const SetCreditCapsInputSchema = z
	.object({
		tediCaps: z
			.array(
				z.object({
					tediId: z.string().min(1),
					monthlyCapCredits: CreditCapInputSchema,
				}),
			)
			.max(200)
			.optional(),
		memberCaps: z
			.array(
				z.object({
					userId: z.string().min(1),
					monthlyCapCredits: CreditCapInputSchema,
				}),
			)
			.max(200)
			.optional(),
		/**
		 * Default monthly cap for members without an explicit cap row.
		 * Omitted leaves the current value; null clears it.
		 */
		defaultMemberCapCredits: CreditCapInputSchema.optional(),
	})
	.strict();

export const MAX_MEMBER_TOP_UP_CREDITS = 100_000_000;

export const TopUpMemberCreditsInputSchema = z
	.object({
		/** The member's sign-in subject, as listed under members[].userId. */
		userId: z.string().min(1).max(200),
		credits: z.number().int().positive().max(MAX_MEMBER_TOP_UP_CREDITS),
		reason: z.string().max(500).optional(),
		idempotencyKey: z.string().min(8).max(300),
	})
	.strict();
export type TopUpMemberCreditsInput = z.infer<
	typeof TopUpMemberCreditsInputSchema
>;

export const ResetCreditUsageInputSchema = z
	.object({
		subjectKind: z.enum(["tedi", "member"]),
		/** The tedi id (tedis[].tediId) or the member's sign-in subject (members[].userId). */
		subjectKey: z
			.string()
			.min(1)
			.max(200)
			.describe("The tedi id or the member's userId"),
		reason: z.string().max(500).optional(),
	})
	.strict();

export const GrantUsageResetInputSchema = z
	.object({
		organizationId: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"The organization that receives the reset; defaults to the current organization",
			),
		expiresAt: z.iso
			.datetime({ offset: true })
			.describe(
				"When the reset expires, ISO 8601; in the future and at most a year ahead",
			),
		reason: z.string().max(500).optional(),
		idempotencyKey: z
			.string()
			.min(8)
			.max(300)
			.optional()
			.describe(
				"Retrying with the same key grants no second reset to the organization",
			),
	})
	.strict();

export const UseUsageResetInputSchema = z
	.object({ reason: z.string().max(500).optional() })
	.strict();

export const ListUsageResetsInputSchema = z
	.object({
		organizationId: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Platform admins only: the organization whose resets to list; defaults to the current organization",
			),
	})
	.strict()
	.optional();

export const UsageResetSchema = z.object({
	id: z.string(),
	grantedAt: z.string(),
	expiresAt: z.string(),
	reason: z.string().nullable(),
	usedAt: z.string().nullable(),
	status: z.enum(["available", "used", "expired"]),
});

export const UsageResetHistoryEventSchema = z.object({
	kind: z.enum(["received", "used", "expired"]),
	at: z.string(),
	resetId: z.string(),
});

export const UsageResetsSchema = z.object({
	/** Usable resets, the next one to be used first. */
	available: z.array(UsageResetSchema),
	/** Received, used and expired events from the past 30 days, newest first. */
	history: z.array(UsageResetHistoryEventSchema),
});
export type UsageResets = z.infer<typeof UsageResetsSchema>;

export const UseUsageResetResponseSchema = z.union([
	z.strictObject({
		resets: UsageResetsSchema,
		credits: BillingCreditsSchema,
	}),
	z.strictObject({
		message: z.string(),
	}),
]);

export const SetPayAsYouGoInputSchema = z
	.object({
		enabled: z.boolean(),
		monthlyCapMicros: PayAsYouGoMonthlyCapMicrosSchema.nullable().describe(
			"Monthly EUR cap for pay-as-you-go credits; required while enabled",
		),
	})
	.strict()
	.superRefine((value, ctx) => {
		if (value.enabled && value.monthlyCapMicros === null) {
			ctx.addIssue({
				code: "custom",
				path: ["monthlyCapMicros"],
				message: "A monthly cap is required when pay-as-you-go is enabled",
			});
		}
	});

export const SetAccountCreditsInputSchema = z
	.object({
		organizationId: z.string().min(1),
		includedCreditsOverride: CreditCountSchema.max(1_000_000_000).nullable(),
		reason: z.string().min(3).max(500),
	})
	.strict();

export const SetAccountCreditsResponseSchema = z.object({
	organizationId: z.string(),
	includedCredits: CreditCountSchema,
	includedCreditsOverride: CreditCountSchema.nullable(),
	entitlementVersion: z.number().int().positive(),
});

export const GrantTopUpCreditsInputSchema = z
	.object({
		organizationId: z.string().min(1),
		credits: z.number().int().positive().max(100_000_000),
		idempotencyKey: z.string().min(8).max(300),
		reason: z.string().min(3).max(500),
	})
	.strict();

export const GrantTopUpCreditsResponseSchema = z.object({
	topUpId: z.string(),
	credits: z.number().int().positive(),
	expiresAt: z.string(),
});
