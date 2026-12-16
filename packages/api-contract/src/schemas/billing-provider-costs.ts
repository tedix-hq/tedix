/**
 * Provider cost schemas: voice provider usage, provider reconciliation,
 * Cloudflare costs and platform cost margin.
 */

import * as z from "zod";
import { CreditFxRateSchema } from "./billing";
import { JsonValueSchema } from "./common";

export const RecordVoiceProviderUsageInputSchema = z
	.object({
		organizationId: z.string().min(1),
		tediId: z.string().min(1).nullable().optional(),
		providerUsageId: z.string().min(8).max(300),
		gatewayLogId: z.string().min(1).max(300).nullable().optional(),
		provider: z.string().min(1).max(100),
		model: z.string().min(1).max(200),
		usageKind: z.enum(["voice_stt", "voice_tts"]),
		unit: z.enum(["seconds", "characters"]),
		quantity: z.number().int().positive().max(10_000_000),
		occurredAt: z.string().datetime(),
		metadata: z.record(z.string(), JsonValueSchema).optional(),
	})
	.refine(
		(value) =>
			(value.usageKind === "voice_stt" && value.unit === "seconds") ||
			(value.usageKind === "voice_tts" && value.unit === "characters"),
		{
			message: "voice_stt uses seconds and voice_tts uses characters",
			path: ["unit"],
		},
	);
export type RecordVoiceProviderUsageInput = z.infer<
	typeof RecordVoiceProviderUsageInputSchema
>;

export const RecordVoiceProviderUsageResponseSchema = z.object({
	usageId: z.string(),
	providerCostMicros: z.number().int().nonnegative(),
	providerCostQuality: z.literal("estimated"),
	rateCardVersion: z.string().nullable(),
});
export type RecordVoiceProviderUsageResponse = z.infer<
	typeof RecordVoiceProviderUsageResponseSchema
>;

export const ProviderReconciliationInputSchema = z
	.object({
		provider: z.string().min(1).max(100),
		providerResource: z.string().max(300).default(""),
		periodStart: z.string().datetime(),
		periodEnd: z.string().datetime(),
		providerCostMicros: z.number().int().nonnegative(),
		evidenceRef: z.string().min(1).max(1_000),
		approved: z.boolean().default(false),
		metadata: z.record(z.string(), JsonValueSchema).optional(),
	})
	.refine(
		(value) => Date.parse(value.periodEnd) > Date.parse(value.periodStart),
		{
			message: "periodEnd must be after periodStart",
			path: ["periodEnd"],
		},
	);
export type ProviderReconciliationInput = z.infer<
	typeof ProviderReconciliationInputSchema
>;

export const ProviderReconciliationResponseSchema = z.object({
	id: z.string(),
	status: z.enum(["pending", "matched", "variance", "approved"]),
	ledgerCostMicros: z.number().int(),
	providerCostMicros: z.number().int(),
	varianceMicros: z.number().int(),
	usageRowCount: z.number().int(),
	reconciledAt: z.string().nullable(),
});
export type ProviderReconciliationResponse = z.infer<
	typeof ProviderReconciliationResponseSchema
>;

export const CloudflareCostsInputSchema = z.object({ day: z.iso.date() });
export const CloudflareCostsResponseSchema = z.object({
	rows: z.array(
		z.object({
			accountId: z.string(),
			service: z.string(),
			day: z.iso.date(),
			costMicros: z.number().int(),
			consumedQuantity: z.number().nullable(),
			consumedUnit: z.string().nullable(),
			fetchedAt: z.string(),
		}),
	),
});

export const PlatformCostMarginInputSchema = z
	.object({ from: z.iso.date(), to: z.iso.date() })
	.refine(
		({ from, to }) => {
			const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
			return days >= 0 && days < 30;
		},
		{ message: "Choose an ordered window of at most 30 UTC days" },
	);
export const PlatformMeterMarginSchema = z.object({
	meter: z.enum(["tool_runs", "background_work", "storage", "ai"]),
	name: z.string(),
	revenueCredits: z.number().int(),
	revenueEurMicros: z.number().int(),
	costUsdMicros: z.number().int(),
	costEurMicros: z.number().int().nullable(),
	marginMicros: z.number().int().nullable(),
	marginBps: z.number().int().nullable(),
	attributedServices: z.array(z.string()),
});
export const PlatformCostMarginResponseSchema = z.object({
	from: z.iso.date(),
	to: z.iso.date(),
	products: CloudflareCostsResponseSchema.shape.rows,
	meters: z.array(PlatformMeterMarginSchema),
	unattributed: z.array(
		z.object({ service: z.string(), costUsdMicros: z.number().int() }),
	),
	fx: CreditFxRateSchema.nullable(),
});
