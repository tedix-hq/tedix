import * as z from "zod";

export const ProviderOnboardingSchema = z.object({
	enabled: z.boolean(),
	providerAppId: z.uuid(),
	providerApiKeyId: z.uuid(),
	allowedOrigin: z
		.url()
		.refine((value) => URL.canParse(value) && new URL(value).origin === value, {
			message: "Use an origin without a path",
		}),
	hostTenantArgument: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
	hostTenantNamespace: z.string().regex(/^[a-z][a-z0-9_]{1,127}$/),
	ownerUserId: z.string().min(1),
	ownerEmail: z.email(),
	billingPlanKey: z.enum(["growth", "business", "enterprise"]),
	language: z
		.string()
		.min(2)
		.max(10)
		.optional()
		.describe("Omit to use the standard worker language."),
	timezone: z
		.string()
		.max(100)
		.optional()
		.describe("Omit to use the standard worker timezone."),
	personality: z
		.string()
		.max(10000)
		.optional()
		.describe("Omit to use the standard worker instructions."),
});
