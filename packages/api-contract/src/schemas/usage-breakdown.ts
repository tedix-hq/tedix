import * as z from "zod";
import { ReviewedProviderCostSummarySchema } from "./cost-provenance";

/** Usage totals per model, for organization and agent usage. */
export const ModelBreakdownSchema = z.object({
	...ReviewedProviderCostSummarySchema.shape,
	model: z.string(),
	provider: z.string().nullable(),
	providerResource: z.string().nullable(),
	deployment: z.string().nullable(),
	totalInputTokens: z.number(),
	totalOutputTokens: z.number(),
	totalCacheReadTokens: z.number(),
	totalCacheWriteTokens: z.number(),
	totalTokens: z.number(),
	totalCostUsd: z
		.number()
		.nullable()
		.describe(
			"Null when contributing cost evidence is incomplete; known subtotal remains separate and explicit zero is preserved.",
		),
	snapshotCount: z.number(),
});

/** Usage totals per source and session type. */
export const SourceBreakdownSchema = z.object({
	...ReviewedProviderCostSummarySchema.shape,
	source: z.string(),
	sessionType: z.string(),
	totalInputTokens: z.number(),
	totalOutputTokens: z.number(),
	totalCacheReadTokens: z.number(),
	totalCacheWriteTokens: z.number(),
	totalTokens: z.number(),
	totalCostUsd: z
		.number()
		.nullable()
		.describe(
			"Null when contributing cost evidence is incomplete; known subtotal remains separate and explicit zero is preserved.",
		),
	rowCount: z.number(),
});
