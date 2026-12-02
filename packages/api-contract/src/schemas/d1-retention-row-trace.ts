import * as z from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);

/** Prefixed so a trace's receipt folder never collides with a `cron-<ms>` run. */
export const D1RetentionRowTraceCorrelationIdSchema = z
	.string()
	.regex(/^trace-[a-zA-Z0-9_.-]{8,120}$/);

export const D1RetentionRowTraceInputSchema = z.object({
	table: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
	organizationId: z.string().min(1).max(200),
	rowId: z.string().min(1).max(500),
	/** Joins the receipt, logs line and audit event; generated when omitted. */
	correlationId: D1RetentionRowTraceCorrelationIdSchema.optional(),
	/** A dry run checks the row against the policy and changes nothing. */
	dryRun: z.boolean().default(true),
});

/** Why the row is not an allowed retention row; nothing was written. */
export const D1RetentionRowTraceRefusalSchema = z.enum([
	"no_policy",
	"policy_problem",
	"policy_not_move_to_logs_db",
	"logs_db_missing",
	"archive_bucket_missing",
	"partitioned_table",
	"no_tenant_column",
	"row_not_found",
	"other_organization",
	"not_expired",
	"pinned",
]);

export const D1RetentionRowTraceStepSchema = z.enum([
	"logs_copy",
	"archive",
	"historical_read",
	"source_removal",
]);

export const D1RetentionRowTraceReceiptSchema = z.object({
	correlationId: D1RetentionRowTraceCorrelationIdSchema,
	table: z.string(),
	organizationId: z.string(),
	rowId: z.string(),
	dryRun: z.boolean(),
	tracedAt: z.iso.datetime(),
	build: z.string().nullable(),
	coreStore: z.enum(["d1", "postgres"]),
	/** planned: allowed, dry run. traced: every step passed. stopped: a step failed its check. */
	outcome: z.enum(["refused", "planned", "traced", "stopped"]),
	refusal: D1RetentionRowTraceRefusalSchema.nullable(),
	/** The policy problem code when `refusal` is `policy_problem`. */
	policyProblem: z.string().nullable(),
	stoppedAt: D1RetentionRowTraceStepSchema.nullable(),
	/** The error a stopped step raised, when it raised one. */
	error: z.string().nullable(),
	policy: z
		.object({
			mode: z.string(),
			keepDays: z.number().int(),
			cutoff: z.union([
				z.number(),
				z.string(),
				z.object({ standard: z.number(), telemetry: z.number() }),
			]),
		})
		.nullable(),
	steps: z.object({
		logsCopy: z
			.object({
				/** The logs id already held this row before the copy. */
				presentBefore: z.boolean(),
				status: z.enum(["verified", "conflict"]),
				divergentColumns: z.array(z.string()),
			})
			.nullable(),
		archive: z
			.object({
				key: z.string(),
				sha256: digest,
				compressedBytes: z.number().int().positive(),
				/** SHA-256 of the bytes read back from R2. */
				readback: z.enum(["verified", "missing", "checksum_mismatch"]),
			})
			.nullable(),
		/** The row under the organization's scope in LOGS_DB, before the source removal. */
		historicalRead: z
			.object({ logsDb: z.enum(["matching", "divergent", "missing"]) })
			.nullable(),
		sourceRemoval: z
			.object({
				deleted: z.boolean(),
				/** The same tenant-scoped read against the core store after the delete. */
				core: z.enum(["absent", "present"]),
			})
			.nullable(),
	}),
	/** R2 key of the stored receipt; null for dry runs and refusals. */
	receiptKey: z.string().nullable(),
});

export type D1RetentionRowTraceInput = z.infer<
	typeof D1RetentionRowTraceInputSchema
>;
export type D1RetentionRowTraceReceipt = z.infer<
	typeof D1RetentionRowTraceReceiptSchema
>;
export type D1RetentionRowTraceRefusal = z.infer<
	typeof D1RetentionRowTraceRefusalSchema
>;
