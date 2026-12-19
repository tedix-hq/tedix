import * as z from "zod";

export const VerticalSchema = z.enum([
	"ecommerce",
	"marketplace",
	"automotive",
	"real_estate",
	"jobs",
	"travel",
	"crypto",
	"content",
	"services",
]);
export type Vertical = z.infer<typeof VerticalSchema>;

export const AppCapabilitiesSchema = z
	.object({
		vertical: VerticalSchema.optional(),
		checkout: z
			.object({
				enabled: z.boolean(),
				methods: z
					.array(z.enum(["native", "redirect", "deeplink", "modal"]))
					.optional(),
				nativePayments: z.boolean().optional(),
				minOrderValue: z.number().optional(),
				currency: z.string().optional(),
			})
			.optional(),
		cart: z
			.object({
				enabled: z.boolean(),
				persistCart: z.boolean().optional(),
				maxItems: z.number().optional(),
				expirationHours: z.number().optional(),
			})
			.optional(),
		wishlist: z
			.object({
				enabled: z.boolean(),
				maxItems: z.number().optional(),
			})
			.optional(),
		compare: z
			.object({
				enabled: z.boolean(),
				maxItems: z.number().optional(),
			})
			.optional(),
		map: z
			.object({
				enabled: z.boolean(),
				defaultCenter: z
					.object({ lat: z.number(), lng: z.number() })
					.optional(),
				defaultZoom: z.number().optional(),
			})
			.optional(),
		externalCta: z
			.object({
				enabled: z.boolean(),
				ctaText: z.string().optional(),
				ctaUrl: z.string().optional(),
				openInNewTab: z.boolean().optional(),
				utmParams: z
					.object({
						source: z.string().optional(),
						medium: z.string().optional(),
						campaign: z.string().optional(),
					})
					.optional(),
			})
			.optional(),
		// Payment methods supported
		paymentMethods: z
			.array(
				z.enum([
					"credit_card",
					"paypal",
					"apple_pay",
					"google_pay",
					"klarna",
					"sofort",
					"ideal",
					"giropay",
					"crypto",
					"bank_transfer",
					"invoice",
				]),
			)
			.optional(),
		// Metadata about capabilities update
		capabilitiesUpdatedAt: z.string().optional(),
		capabilitiesSource: z.enum(["auto", "manual"]).optional(),
	})
	.passthrough();
export type AppCapabilities = z.infer<typeof AppCapabilitiesSchema>;
