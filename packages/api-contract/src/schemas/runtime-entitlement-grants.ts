import * as z from "zod";

export const RuntimeEntitlementStatusSchema = z.enum([
	"trial",
	"active",
	"past_due",
	"cancelled",
	"suspended",
]);

export const RuntimeEntitlementGrantSchema = z.object({
	key: z.string().min(1),
	status: z.enum(["active", "inactive"]),
	source: z.enum(["license", "managed-plan", "operator", "internal"]),
});
export type RuntimeEntitlementGrant = z.infer<
	typeof RuntimeEntitlementGrantSchema
>;

export const RuntimeEntitlementSchema = z.object({
	organizationId: z.string().min(1),
	status: RuntimeEntitlementStatusSchema,
	effectivePeriod: z.object({
		startsAt: z.string(),
		endsAt: z.string(),
	}),
	profile: z.object({
		key: z.string().min(1),
		name: z.string().min(1),
	}),
	limits: z.object({
		includedMonthlyCredits: z.number().int().nonnegative(),
		maxTedis: z.number().int().nonnegative(),
		maxCronJobsPerTedi: z.number().int().nonnegative(),
		maxIterationsPerTask: z.number().int(),
	}),
	grants: z.array(RuntimeEntitlementGrantSchema),
	source: z.enum(["installation", "managed-plan", "external", "operator"]),
	version: z.number().int().positive(),
});
export type RuntimeEntitlement = z.infer<typeof RuntimeEntitlementSchema>;
