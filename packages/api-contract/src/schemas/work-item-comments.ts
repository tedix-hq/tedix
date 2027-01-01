import * as z from "zod";
import { WorkItemIdOrPrefixSchema } from "./work-item-id";
import { JsonRecordSchema } from "@tedix/api-contract/schemas/work-item-fields";

export const WorkItemCommentAuthorTypeSchema = z.enum([
	"user",
	"tedi",
	"external_agent",
	"system",
]);

export const WorkItemCommentIdSchema = z.string().min(1);

export const WorkItemCommentMentionSchema = z
	.object({
		start: z.int().nonnegative(),
		end: z.int().positive(),
		tediId: z.string().min(1).max(200).optional(),
		userId: z.string().min(1).max(200).optional(),
	})
	.strict()
	.refine(({ tediId, userId }) => !tediId || !userId);
export type WorkItemCommentMention = z.infer<
	typeof WorkItemCommentMentionSchema
>;

export const WorkItemCommentSchema = z.object({
	id: WorkItemCommentIdSchema,
	workItemId: z.uuid(),
	orgId: z.uuid(),
	authorType: WorkItemCommentAuthorTypeSchema.or(z.literal("imported")),
	authorId: z.string().nullable(),
	body: z.string(),
	metadata: JsonRecordSchema.nullable(),
	createdAt: z.string(),
});
export type WorkItemComment = z.infer<typeof WorkItemCommentSchema>;

export const WORK_ITEM_COMMENT_PAGE_SIZE = 20;

export const WorkItemCommentCursorSchema = z.strictObject({
	at: z.string().min(1),
	id: WorkItemCommentIdSchema,
});
export const WorkItemCommentPageSchema = z.object({
	comments: z
		.array(WorkItemCommentSchema)
		.max(WORK_ITEM_COMMENT_PAGE_SIZE)
		.describe("Comments in this page, in chronological order."),
	commentsNextCursor: WorkItemCommentCursorSchema.nullable().describe(
		"Pass this cursor to listComments for the next page in the same order. Null means there are no more comments in that direction.",
	),
	ownCommentIds: z
		.array(WorkItemCommentIdSchema)
		.optional()
		.describe(
			"Ids of comments on this page that the caller may edit or delete.",
		),
});
export const ListWorkItemCommentsInputSchema = z.strictObject({
	id: WorkItemIdOrPrefixSchema,
	order: z
		.enum(["newest", "oldest"])
		.optional()
		.describe(
			"Start from the newest comments by default, or use oldest to page forward from the oldest comments.",
		),
	limit: z.number().int().min(1).max(WORK_ITEM_COMMENT_PAGE_SIZE).optional(),
	focusCommentId: WorkItemCommentIdSchema.max(200)
		.optional()
		.describe(
			"Start the page at this exact comment on the Work Item, including it.",
		),
	cursor: WorkItemCommentCursorSchema.optional().describe(
		"The commentsNextCursor from the previous page, passed unchanged with the same order. Omit it for the first page.",
	),
});
export const ListWorkItemCommentsResultSchema =
	WorkItemCommentPageSchema.extend({
		commentCount: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.describe(
				"Total comments on the Work Item, returned when paging oldest first.",
			),
	});
