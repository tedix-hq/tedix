import * as z from "zod";

export const MemoryRevisionIdSchema = z.string().min(1).max(512);

export const MemoryRevisionReceiptSchema = z.object({
	revisionId: MemoryRevisionIdSchema,
	revision: z.number().int().positive(),
	hash: z.string(),
	writtenAt: z.string(),
	review: z.enum(["pending", "approved", "rejected"]),
	reviewedBy: z.string().optional(),
	reviewedAt: z.string().optional(),
	reviewNote: z.string().optional(),
	reviewChangeRecordId: z.string().optional(),
	rolledBackFrom: z.string().optional(),
	provenance: z.object({ changeRecordId: z.string().optional() }),
});

export const MemoryRevisionHistorySchema = z.object({
	revisions: z.array(MemoryRevisionReceiptSchema),
});

/** A portable memory bundle: one JSON revision per line, history oldest first. */
export const MemoryExportBundleSchema = z.object({
	bundle: z.string(),
	keys: z.number().int().nonnegative(),
	revisions: z.number().int().nonnegative(),
});
