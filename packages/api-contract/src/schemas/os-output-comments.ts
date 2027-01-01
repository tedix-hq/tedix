import * as z from "zod";
import { OsClientShareResponseSchema } from "./os-share-reviews";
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

/** What each cell of a row said, by column, to know the row again. */
const RowSignatureSchema = z.record(z.string(), z.string());

/** Cells a comment is about: where they are, and what they last said. */
export const CellPlaceSchema = z.strictObject({
	sheetId: z.string(),
	sheetName: z.string(),
	range: z.string().describe("Such as B4 or B4:C6."),
	text: z.string(),
	firstRow: z.number().int().nonnegative(),
	lastRow: z.number().int().nonnegative(),
	firstColumnId: z.string(),
	lastColumnId: z.string(),
	first: RowSignatureSchema,
	last: RowSignatureSchema,
});
export type CellPlace = z.infer<typeof CellPlaceSchema>;

/** A slide a comment is about, or one element on it. */
export const SlidePlaceSchema = z.strictObject({
	slideId: z.string(),
	elementId: z.string().optional(),
	number: z.number().int().positive(),
	/** What the slide or the element last said. */
	text: z.string(),
});
export type SlidePlace = z.infer<typeof SlidePlaceSchema>;

/** What in a file a comment is about. */
export const OsOutputCommentAnchorSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("text"), passage: TextPassageSchema }),
	z.strictObject({ kind: z.literal("cells"), cells: CellPlaceSchema }),
	z.strictObject({ kind: z.literal("slide"), slide: SlidePlaceSchema }),
]);
export type OsOutputCommentAnchor = z.infer<typeof OsOutputCommentAnchorSchema>;

export const OsOutputCommentSchema = z.object({
	id: z.string(),
	/** Imported authors are display names from the source file. */
	authorType: WorkItemCommentAuthorTypeSchema.or(
		z.enum(["imported_word", "imported_excel"]),
	),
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
	anchor: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("text"), passage: TextPassageSchema }),
		z.object({
			kind: z.literal("cells"),
			cells: CellPlaceSchema.omit({ first: true, last: true }),
		}),
		z.object({ kind: z.literal("slide"), slide: SlidePlaceSchema }),
	]),
	/** False once what it is about was deleted; the anchor keeps its last text. */
	present: z.boolean(),
	/** The saved revision the anchor was last matched with. */
	revision: z.number().int().nonnegative(),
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

const WordCommentMessageSchema = z.strictObject({
	authorName: z.string().trim().min(1).max(200),
	body,
	createdAt: z.iso.datetime().optional(),
});
export type WordCommentMessage = z.infer<typeof WordCommentMessageSchema>;
export const ImportedWordCommentSchema = WordCommentMessageSchema.extend({
	start: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
	text: TextPassageSchema.shape.text,
	replies: z
		.array(WordCommentMessageSchema)
		.max(OS_OUTPUT_COMMENTS_PER_THREAD_MAX - 1)
		.optional(),
});
export type ImportedWordComment = z.infer<typeof ImportedWordCommentSchema>;
export type WordCommentReview = WordCommentMessage &
	Pick<ImportedWordComment, "replies">;

export const ImportedExcelCommentSchema = WordCommentMessageSchema.extend({
	sheetId: z.string().min(1).max(80),
	row: z.number().int().nonnegative(),
	column: z.number().int().nonnegative(),
	replies: ImportedWordCommentSchema.shape.replies,
});
export type ImportedExcelComment = z.infer<typeof ImportedExcelCommentSchema>;

export const WordExportCommentCountsSchema = z.object({
	included: z.number().int().nonnegative(),
	skipped: z.number().int().nonnegative(),
});
export type WordExportCommentCounts = z.infer<
	typeof WordExportCommentCountsSchema
>;

export const includeOfficeComments = z
	.boolean()
	.optional()
	.describe(
		"Word or Excel only. Include internal open comments and their replies. Defaults to false. Set true only when the person asks to include comments.",
	);

export const ListOsOutputCommentsInputSchema = z.strictObject({
	outputId,
	mentionUserIds: z
		.array(z.string().min(1).max(200))
		.max(100)
		.optional()
		.describe("Check which of these mention candidates can open the file."),
	resolved: z
		.boolean()
		.optional()
		.describe("True for resolved ones only, false for open ones only."),
});
export const ListOsOutputCommentsResultSchema = z.object({
	threads: z.array(OsOutputCommentThreadSchema),
	clientAnswers: z
		.array(OsClientShareResponseSchema.extend({ shareLinkId: z.uuid() }))
		.optional()
		.describe(
			"Client answers on shared versions of this file, visible to the workspace team.",
		),
	/** Whether the caller may comment, answer and resolve. */
	canComment: z.boolean(),
	/** Requested mention candidates who can open the file. */
	mentionUserIdsWithAccess: z.array(z.string()).optional(),
	/** Who the caller is on a change they suggest, when they may suggest one. */
	you: z.object({ by: z.string(), name: z.string() }).optional(),
	/** The caller's unread notices that someone suggested changes in this file. */
	suggestionNotices: z.array(z.string()).optional(),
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
		cells: z
			.strictObject({
				sheet: z.string().min(1).max(120).describe("The sheet's name or id."),
				range: z.string().min(2).max(24).describe("Such as B4 or B4:C6."),
				revision: z
					.number()
					.int()
					.positive()
					.optional()
					.describe(
						"The saved revision the range was read from; the comment follows later changes. Omit for the latest.",
					),
			})
			.optional()
			.describe("Start a new thread on cells of a spreadsheet."),
		slide: z
			.strictObject({
				slideId: z.string().min(1).max(80),
				elementId: z
					.string()
					.min(1)
					.max(80)
					.optional()
					.describe("One element of the slide; omit for the whole slide."),
			})
			.optional()
			.describe("Start a new thread on a slide of a presentation."),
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
		({ threadId, passage, cells, slide }) =>
			[threadId, passage, cells, slide].filter(Boolean).length === 1,
		"Pass threadId to answer, or one of passage, cells and slide to start a new thread",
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
