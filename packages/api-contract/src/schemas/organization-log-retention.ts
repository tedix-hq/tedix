import { z } from "zod";

export const OrganizationLogRetentionInputSchema = z.strictObject({
	workItemId: z.uuid(),
	attemptId: z.uuid(),
	recordDay: z.iso.date().describe("UTC day by record timestamp"),
	archiveDay: z.iso
		.date()
		.optional()
		.describe("UTC day by checkpoint sealing time"),
});

const count = z.number().int().nonnegative();

export const OrganizationLogRetentionSummarySchema = z.object({
	store: z.literal("organization-log"),
	observedAt: z.iso.datetime(),
	cutoff: z.iso.datetime(),
	range: z.object({
		recordDay: z.iso.date(),
		liveBeforeCutoff: count,
		liveAtOrAfterCutoff: count,
		manifestKeys: z.array(z.string()),
		hasMoreManifestKeys: z.boolean(),
	}),
	archive: z
		.object({
			day: z.iso.date(),
			manifestKey: z.string(),
			status: z.enum(["verified", "empty", "unverified", "unavailable"]),
			retainedCheckpoints: count,
			indexedCheckpoints: count,
			liveBeforeCutoff: count,
			liveAtOrAfterCutoff: count,
			verifiedBundles: count,
			verifiedRecords: count,
			verifiedRecordsBeforeCutoff: count,
			coveredCheckpointsBeforeCutoff: count,
			indexCoversVerifiedPrunedRecords: z.boolean(),
		})
		.nullable(),
});

export const OrganizationLogRetentionOutputSchema = z.object({
	...OrganizationLogRetentionSummarySchema.shape,
	workspaceBuild: z.string(),
	policyRevisionId: z.string(),
	workItemId: z.uuid(),
	attemptId: z.uuid(),
});

export type OrganizationLogRetentionSummary = z.infer<
	typeof OrganizationLogRetentionSummarySchema
>;
