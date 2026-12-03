import { z } from "zod";

const billingWindow = z
	.strictObject({
		periodStart: z.iso.date(),
		periodEnd: z.iso.date(),
		providerResource: z.string().max(128).default(""),
	})
	.refine(({ periodStart, periodEnd }) => {
		const duration = Date.parse(periodEnd) - Date.parse(periodStart);
		return duration > 0 && duration <= 31 * 86_400_000;
	}, "Specify a nonempty billing window of at most 31 days");

export const PlatformCallCostParityInputSchema = z.strictObject({
	workItemId: z.uuid(),
	attemptId: z.uuid(),
	archiveDay: z.iso.date().optional(),
	row: z
		.strictObject({
			id: z.string().min(1).max(256),
			archiveKey: z.string().min(1).max(1024).optional(),
		})
		.optional(),
	billing: billingWindow.optional(),
});

const copyComparison = z.strictObject({
	status: z.enum(["unavailable", "missing", "uncompared", "match", "mismatch"]),
	divergentColumns: z.array(z.string()),
});

export const PlatformCallCostParityOutputSchema = z.strictObject({
	observedAt: z.iso.datetime(),
	build: z.string(),
	policyRevisionId: z.string(),
	workItemId: z.uuid(),
	attemptId: z.uuid(),
	policy: z
		.strictObject({
			mode: z.string(),
			keepDays: z.number(),
			effectiveKeepDays: z.number(),
			maxRowsPerRun: z.number(),
			lastRunAt: z.string().nullable(),
			archivedRowsTotal: z.number(),
			deletedRowsTotal: z.number(),
			updatedAt: z.string(),
			problem: z.string().nullable(),
		})
		.nullable(),
	archive: z
		.strictObject({
			keys: z.array(z.string()),
			truncated: z.boolean(),
		})
		.nullable(),
	row: z
		.strictObject({
			id: z.string(),
			core: z
				.strictObject({
					gatewayLogId: z.string(),
					gatewayIdentity: z.enum(["same_row", "missing", "conflict"]),
					fingerprint: z.string(),
				})
				.nullable(),
			logs: copyComparison,
			archive: copyComparison
				.extend({ sha256: z.string().nullable() })
				.nullable(),
		})
		.nullable(),
	billing: z
		.strictObject({
			provider: z.literal("workers-ai"),
			providerResource: z.string(),
			periodStart: z.string(),
			periodEnd: z.string(),
			spend: z.strictObject({
				callCount: z.number(),
				totalTokens: z.number(),
				knownCostUsd: z.number(),
				quarantinedCalls: z.number(),
			}),
			reconciliation: z
				.strictObject({
					status: z.string(),
					ledgerCostMicros: z.number(),
					providerCostMicros: z.number(),
					varianceMicros: z.number(),
					usageRowCount: z.number(),
					reconciledAt: z.string().nullable(),
				})
				.nullable(),
		})
		.nullable(),
});

export type PlatformCallCostParityInput = z.infer<
	typeof PlatformCallCostParityInputSchema
>;
export type PlatformCallCostParityOutput = z.infer<
	typeof PlatformCallCostParityOutputSchema
>;
