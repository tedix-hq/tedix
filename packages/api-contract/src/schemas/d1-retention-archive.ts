import * as z from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const D1RetentionArchiveReadInputSchema = z.object({
	scheduledTime: z.number().int().min(0).max(253_402_300_799_999),
	table: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
	cursor: z.string().min(1).max(4096).optional(),
});

export const D1RetentionArchiveCohortSchema = z.object({
	rowCount: z.number().int().positive(),
	// Hash the JSON array of primary keys in archive order.
	rowIdsSha256: digest,
	// Hash the uncompressed NDJSON, including its final newline.
	rowContentsSha256: digest,
});

export const D1RetentionArchiveReceiptSchema = z.object({
	organizationId: z.string().min(1),
	runId: z.string().regex(/^cron-\d+$/),
	scheduledAt: z.iso.datetime(),
	build: z.string().min(1),
	table: z.string(),
	policy: z.object({
		mode: z.literal("move_to_logs_db"),
		keepDays: z.number().int(),
		maxRowsPerRun: z.number().int(),
		cutoff: z.union([
			z.number(),
			z.string(),
			z.object({ standard: z.number(), telemetry: z.number() }),
		]),
	}),
	objectKey: z.string().min(1).max(1024),
	compressedBytes: z.number().int().positive(),
	sha256: digest,
	cohort: D1RetentionArchiveCohortSchema,
});

export const D1RetentionArchiveReadResultSchema = z.object({
	receipt: D1RetentionArchiveReceiptSchema.nullable(),
	readback: z
		.discriminatedUnion("status", [
			z.object({ status: z.literal("missing") }),
			z.object({
				status: z.literal("size_mismatch"),
				compressedBytes: z.number(),
			}),
			z.object({
				status: z.enum(["checksum_mismatch", "invalid_rows"]),
				sha256: digest,
			}),
			z.object({
				status: z.enum(["verified", "cohort_mismatch"]),
				sha256: digest,
				cohort: D1RetentionArchiveCohortSchema,
			}),
		])
		.nullable(),
	nextCursor: z.string().nullable(),
});

export type D1RetentionArchiveReceipt = z.infer<
	typeof D1RetentionArchiveReceiptSchema
>;
export type D1RetentionArchiveReadResult = z.infer<
	typeof D1RetentionArchiveReadResultSchema
>;
