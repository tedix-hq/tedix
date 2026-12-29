import * as z from "zod";
import {
	WorkItemCommentAuthorTypeSchema,
	WorkItemCommentMentionSchema,
} from "./work-item-comments";

/** Text a comment is about, with the text beside it so it can be found again. */
export const TextPassageSchema = z.strictObject({
	text: z.string().min(1).max(5_000),
	before: z.string().max(200),
	after: z.string().max(200),
	start: z.number().int().nonnegative(),
});
export type TextPassage = z.infer<typeof TextPassageSchema>;

/**
 * What in a file a comment is about. Documents use text; a cell of a sheet or
 * an element of a slide can become further kinds without a new store.
 */
export const OsOutputCommentAnchorSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("text"), passage: TextPassageSchema }),
]);
export type OsOutputCommentAnchor = z.infer<typeof OsOutputCommentAnchorSchema>;

export const OsOutputCommentSchema = z.object({
	id: z.string(),
	authorType: WorkItemCommentAuthorTypeSchema,
	authorId: z.string(),
	authorName: z.string(),
	/** Set when an agent wrote it for this person in a workspace chat. */
	throughAgent: z.literal(true).optional(),
	body: z.string(),
	createdAt: z.string(),
	/** The caller wrote it and may delete it. */
	own: z.literal(true).optional(),
});
export type OsOutputComment = z.infer<typeof OsOutputCommentSchema>;

export const OsOutputCommentThreadSchema = z.object({
	id: z.string().describe("Pass this to answer, resolve or reopen."),
	anchor: OsOutputCommentAnchorSchema,
	/** False once the passage was deleted; the anchor keeps its last text. */
	present: z.boolean(),
	resolvedAt: z.string().nullable(),
	resolvedByType: WorkItemCommentAuthorTypeSchema.nullable(),
	resolvedById: z.string().nullable(),
	comments: z.array(OsOutputCommentSchema),
});
export type OsOutputCommentThread = z.infer<typeof OsOutputCommentThreadSchema>;

export const OS_OUTPUT_COMMENT_THREADS_MAX = 200;
export const OS_OUTPUT_COMMENTS_PER_THREAD_MAX = 200;

const outputId = z.uuid();
const body = z.string().trim().min(1).max(10_000);

export const ListOsOutputCommentsInputSchema = z.strictObject({
	outputId,
	resolved: z
		.boolean()
		.optional()
		.describe("True for resolved ones only, false for open ones only."),
});
export const ListOsOutputCommentsResultSchema = z.object({
	threads: z.array(OsOutputCommentThreadSchema),
	/** Whether the caller may comment, answer and resolve. */
	canComment: z.boolean(),
});
export type OsOutputCommentList = z.infer<
	typeof ListOsOutputCommentsResultSchema
>;

export const AddOsOutputCommentInputSchema = z
	.strictObject({
		outputId,
		threadId: z.uuid().optional().describe("Answer this comment thread."),
		passage: z
			.union([z.string().trim().min(1).max(5_000), TextPassageSchema])
			.optional()
			.describe(
				"Start a new thread on this text. Copy it exactly from the document; use enough words that it occurs once.",
			),
		body,
		pickedMentions: z
			.array(WorkItemCommentMentionSchema)
			.max(500)
			.optional()
			.describe(
				"People and tedis chosen in the picker, ordered by start. Offsets are UTF-16 indices into body.",
			),
	})
	.refine(
		(input) => (input.threadId === undefined) !== (input.passage === undefined),
		"Pass threadId to answer, or passage to start a new thread",
	);
export const ResolveOsOutputCommentInputSchema = z.strictObject({
	outputId,
	threadId: z.uuid(),
	resolved: z.boolean().describe("True to resolve, false to reopen."),
});
export const DeleteOsOutputCommentInputSchema = z.strictObject({
	outputId,
	commentId: z.uuid(),
});
