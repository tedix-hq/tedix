import * as z from "zod";

export const RepositoryInspectionOperationSchema = z.enum([
	"status",
	"diff",
	"read",
]);
export const RepositoryInspectionRequestSchema = z
	.object({
		operation: RepositoryInspectionOperationSchema,
		path: z
			.string()
			.min(1)
			.max(4_096)
			.optional()
			.describe(
				"Required for per-file diff/read and absent for status inventory.",
			),
	})
	.superRefine((value, context) => {
		if (value.operation !== "status" && !value.path)
			context.addIssue({ code: "custom", message: "path is required" });
		if (value.operation === "status" && value.path)
			context.addIssue({
				code: "custom",
				message: "status does not accept path",
			});
	});

export const RepositoryChangeStatusSchema = z.enum([
	"added",
	"deleted",
	"modified",
	"type_changed",
	"unmerged",
	"untracked",
	"unknown",
]);
export type RepositoryChangeStatus = z.infer<
	typeof RepositoryChangeStatusSchema
>;

export const RepositoryInspectionTruncationReasonSchema = z.enum([
	"byte_limit",
	"entry_limit",
	"hunk_limit",
	"line_limit",
	"timeout",
]);

export const RepositoryInspectionSkipReasonSchema = z.enum([
	"binary",
	"command_failed",
	"invalid_utf8",
	"unsupported_content_filter",
]);

export const RepositoryChangedFileSchema = z.object({
	path: z.string().min(1).max(4_096),
	status: RepositoryChangeStatusSchema,
	rawStatus: z.string().min(1).max(8),
	untracked: z.boolean(),
});

export const RepositoryDiffLineSchema = z.object({
	kind: z.enum(["addition", "context", "deletion", "meta"]),
	content: z.string().max(16_384),
	oldLine: z.number().int().positive().nullable(),
	newLine: z.number().int().positive().nullable(),
});

export const RepositoryDiffHunkSchema = z.object({
	header: z.string().max(4_096),
	oldStart: z.number().int().nonnegative(),
	oldLines: z.number().int().nonnegative(),
	newStart: z.number().int().nonnegative(),
	newLines: z.number().int().nonnegative(),
	lines: z.array(RepositoryDiffLineSchema).max(2_000),
});

export const RepositoryInspectionResultSchema = z
	.object({
		baselineSha: z.string().regex(/^[a-f0-9]{40}$/),
		currentSha: z.string().regex(/^[a-f0-9]{40}$/),
		generationId: z.string().min(1),
		observedAt: z.string().datetime(),
		nonAtomic: z.literal(true),
		kind: z.enum(["git", "file", "symlink"]),
		dataBase64: z.string().max(750_000),
		stderrBase64: z.string().max(750_000),
		exitCode: z.number().int(),
		timedOut: z.boolean(),
		truncated: z.boolean(),
		truncationReasons: z
			.array(RepositoryInspectionTruncationReasonSchema)
			.max(5),
		files: z
			.array(RepositoryChangedFileSchema)
			.max(200)
			.optional()
			.describe("Typed bounded change inventory returned only by status."),
		entryCount: z
			.number()
			.int()
			.nonnegative()
			.max(200)
			.optional()
			.describe("Bounded inventory count returned only by status."),
		binary: z
			.boolean()
			.optional()
			.describe("Binary classification returned only by per-file inspection."),
		skipReason: RepositoryInspectionSkipReasonSchema.nullable()
			.optional()
			.describe("Why structured content is intentionally unavailable."),
		hunks: z
			.array(RepositoryDiffHunkSchema)
			.max(200)
			.optional()
			.describe("Bounded parsed unified-diff hunks returned by diff."),
		size: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.describe(
				"Observed file size returned when the operation has one file target.",
			),
	})
	.superRefine((value, context) => {
		if (value.truncated !== value.truncationReasons.length > 0)
			context.addIssue({
				code: "custom",
				message: "truncated must match explicit truncation reasons",
			});
		const hunkLines = value.hunks?.flatMap((hunk) => hunk.lines) ?? [];
		if (hunkLines.length > 2_000)
			context.addIssue({ code: "custom", message: "too many diff lines" });
		if (
			(value.hunks ?? []).reduce(
				(total, hunk) => total + hunk.header.length,
				0,
			) +
				hunkLines.reduce((total, line) => total + line.content.length, 0) >
			750_000
		)
			context.addIssue({
				code: "custom",
				message: "structured diff is too large",
			});
		if (value.skipReason === "binary" && value.binary !== true)
			context.addIssue({
				code: "custom",
				message: "binary skip reason requires binary classification",
			});
	});
export type RepositoryInspectionResult = z.infer<
	typeof RepositoryInspectionResultSchema
>;

export const InspectAttemptRepositoryInputSchema =
	RepositoryInspectionRequestSchema.and(
		z.object({ id: z.uuid(), attemptId: z.uuid() }),
	);

export const ProbeAttemptChangesInputSchema = z.object({
	id: z.uuid(),
	attemptId: z.uuid(),
	checkWorkItemId: z.uuid(),
	checkAttemptId: z.uuid(),
});

export const ProbeAttemptChangesResultSchema = z.object({
	delivered: z.literal(true),
	attemptId: z.uuid(),
	harness: z.string().nullable(),
	entryCount: z.number().int().nonnegative(),
	truncated: z.boolean(),
	timedOut: z.boolean(),
	exitCode: z.number().int(),
	requestedAt: z.string(),
	reportedAt: z.string(),
	turnaroundMs: z.number().int().nonnegative().nullable(),
	reusedPriorAnswer: z.boolean(),
});
