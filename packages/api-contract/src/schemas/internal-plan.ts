import * as z from "zod";
import { BillingPlanKeySchema } from "./billing";
import { BillingSettlementModeSchema } from "./billing-settlement-mode";
import { OrganizationFeaturesSchema } from "./organization-features";
import { RuntimeEntitlementSchema } from "./runtime-entitlement-grants";

export const AssignInternalPlanInputSchema = z.object({
	organizationId: z.uuid(),
	planKey: BillingPlanKeySchema,
	idempotencyKey: z.string().trim().min(8).max(128),
	reason: z.string().trim().min(1).max(500),
	endsAt: z.iso
		.datetime()
		.optional()
		.describe(
			"When the organization returns to its current plan, status, period, credits and features. Leave out for a plan that renews every month.",
		),
});

export const AssignInternalPlanResponseSchema = z.object({
	organizationId: z.string(),
	planVersionId: z.string(),
	billingMode: z.literal("internal"),
	alreadyAssigned: z.boolean(),
	endsAt: z.string().nullable(),
	features: OrganizationFeaturesSchema,
	runtime: RuntimeEntitlementSchema,
	active: z.boolean(),
	settlementMode: BillingSettlementModeSchema,
	allowOverage: z.boolean(),
});

export const EndInternalPlanInputSchema = z.object({
	organizationId: z.uuid(),
	assignmentKey: AssignInternalPlanInputSchema.shape.idempotencyKey.describe(
		"The idempotencyKey the plan was assigned with",
	),
	reason: z.string().trim().min(1).max(500),
});

/** The organization's billing state after the end, whoever ended the plan. */
export const EndInternalPlanResponseSchema = z.object({
	organizationId: z.string(),
	alreadyEnded: z.boolean(),
	planKey: BillingPlanKeySchema,
	planVersionId: z.string(),
	billingMode: z.enum(["trial", "stripe", "invoice", "internal"]),
	features: OrganizationFeaturesSchema,
	runtime: RuntimeEntitlementSchema,
	active: z.boolean(),
});
