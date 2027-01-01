import * as z from "zod";
import { OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS } from "../utils/os-output-assets";
import { DOCUMENT_FIELD_KINDS } from "../utils/os-document-template";
import {
	OS_DECK_MAX_SLIDES,
	OS_DOCUMENT_MAX_BLOCKS,
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "../utils/os-output-limits";
import {
	OsCreatedByKindSchema,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import {
	OsDocumentAppearanceSchema,
	OsDocumentBlockSchema,
	OsDocumentPatchOpSchema,
	OsRichTextDocumentSchema,
} from "./os-output-document";
import {
	OsPresentationDeckSchema,
	OsPresentationPatchOpSchema,
	OsPresentationSlideSchema,
} from "./os-output-presentation";
import {
	OsSheetCellSchema,
	OsWorkbookSchema,
	osSheetRangeEditFields,
} from "./os-output-workbook";

export const OsOutputKindSchema = z.enum([
	"document",
	"sheet",
	"presentation",
	"video",
]);

export const OsOutputStatusSchema = z.enum(["active", "archived"]);

/**
 * The file formats an output revision can be exported as.
 *
 * `pdf` and `png` are renderings — the output is laid out as HTML and printed
 * or photographed, so they apply to every kind. The three Office formats are
 * generated from the content model itself and are therefore kind-specific: a
 * spreadsheet becomes a workbook with its cells and formulas, not a picture of
 * one, and there is no meaningful `.xlsx` of a slide deck.
 */
export const OsOutputExportFormatSchema = z.enum([
	"pdf",
	"png",
	"xlsx",
	"docx",
	"pptx",
	"markdown",
	"html",
	"csv",
]);

export const includeWordSuggestions = z
	.boolean()
	.optional()
	.describe(
		"Word only. Set false for the saved text without open suggestions. If omitted or true, keep suggestions as tracked changes.",
	);

/**
 * Which output kinds each export format applies to. Shared by the router,
 * which refuses an inapplicable format, and by the OS, which only offers the
 * applicable ones — one table, so the UI can never show a button the server
 * rejects.
 */
export const OS_OUTPUT_EXPORT_FORMAT_KINDS = {
	pdf: ["document", "sheet", "presentation", "video"],
	png: ["document", "sheet", "presentation", "video"],
	xlsx: ["sheet"],
	docx: ["document"],
	pptx: ["presentation"],
	markdown: ["document"],
	html: ["document", "sheet", "presentation"],
	csv: ["sheet"],
} as const satisfies Record<
	z.infer<typeof OsOutputExportFormatSchema>,
	readonly OsOutputKind[]
>;

/** The export formats offered for one output kind, in presentation order. */
export function osOutputExportFormatsForKind(
	kind: OsOutputKind,
): Array<z.infer<typeof OsOutputExportFormatSchema>> {
	return OsOutputExportFormatSchema.options.filter((format) =>
		(OS_OUTPUT_EXPORT_FORMAT_KINDS[format] as readonly OsOutputKind[]).includes(
			kind,
		),
	);
}

/**
 * One image of an output, asked for by an editor that cannot load images
 * itself or by an agent that wants to look at one.
 */
export const OsOutputImageInputSchema = z.object({
	workspaceId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"The workspace the caller believes the file is in; a file that has moved fails NOT_FOUND. Omit to skip that check.",
		),
	outputId: z.string().uuid(),
	url: z
		.string()
		.max(2_000)
		.regex(
			/^(?:https:\/\/|tedix-asset:[a-f0-9]{64}$)/i,
			"Use an https:// link or a tedix-asset: reference",
		)
		.describe(
			"Either a `tedix-asset:<sha256>` reference from the file's content (an image stored with the file), or an https image link the current revision uses: a slide image, a slide background, the organization logo of a deck with a logo element, or a document image.",
		),
});

export const OsOutputImageResultSchema = z.object({
	dataUrl: z
		.string()
		.describe("The image as a data URL, for display only; never store it."),
});

/** One image to store with an output, so content can name it by reference. */
export const OsOutputImageUploadInputSchema = z.object({
	workspaceId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"The workspace the caller believes the file is in; a file that has moved fails NOT_FOUND. Omit to skip that check.",
		),
	outputId: z.string().uuid(),
	dataUrl: z
		.string()
		.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
		.regex(/^data:image\//i, "Send the image as a data:image/... URL")
		.describe(
			"The image as a data URL: PNG, JPEG, GIF, WebP or self-contained SVG, at most 5 MB.",
		),
});

export const OsOutputImageUploadResultSchema = z.object({
	reference: z
		.string()
		.describe(
			"`tedix-asset:<sha256>`: put it where the content takes an image source (slide element `src`, slide `backgroundImage`, document image `attrs.src`).",
		),
});

/**
 * An in-place edit a workspace app asks for through `outputs.patch`. The kind
 * must match the granted Output; `expectedRevision` is required, so an edit
 * made against a stale read fails as a conflict instead of landing.
 */
export const OsOutputPatchSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("document"),
		ops: z.array(OsDocumentPatchOpSchema).min(1).max(100),
		expectedRevision: z.number().int().positive(),
	}),
	z.strictObject({
		kind: z.literal("presentation"),
		ops: z.array(OsPresentationPatchOpSchema).min(1).max(100),
		expectedRevision: z.number().int().positive(),
	}),
	z.strictObject({
		kind: z.literal("sheet"),
		...osSheetRangeEditFields,
		startRow: osSheetRangeEditFields.startRow.optional(),
		startColumn: osSheetRangeEditFields.startColumn.optional(),
		cells: osSheetRangeEditFields.cells.default([]),
		expectedRevision: z.number().int().positive(),
	}),
]);

const reportFigureRange = z.object({
	outputId: z.uuid(),
	sheetId: z.string().min(1).max(80),
	range: z.string().min(1).max(32),
	revisionId: z.uuid(),
});

/**
 * The semantic content body of one output revision, discriminated by the
 * output's kind — a document is typed blocks, a sheet is a bounded
 * columns-and-rows grid, a presentation is a slide outline. Persisted as the
 * JSON text `os_output_revisions.content`; the router refuses a body whose
 * `kind` does not match the output it revises.
 */
export const OsOutputContentSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("document"),
		includeTitleInWordExport: z
			.boolean()
			.optional()
			.describe(
				"Whether to add the output title as a heading in Word; defaults to true. Word copies keep their original body headings and set this to false.",
			),
		figureSource: reportFigureRange
			.extend({ additional: z.array(reportFigureRange).max(11).optional() })
			.optional()
			.describe(
				"Sheet ranges and revisions last compared by the author. Contains no sheet values.",
			),
		translationReview: z
			.strictObject({
				sourceOutputId: z.uuid(),
				sourceRevision: z.number().int().positive(),
				targetOutputId: z.uuid(),
				targetRevision: z.number().int().positive(),
				reviewed: z
					.array(
						z.strictObject({
							index: z.number().int().nonnegative(),
							sourceRevision: z.number().int().positive(),
						}),
					)
					.max(OS_DOCUMENT_MAX_BLOCKS),
			})
			.optional()
			.describe(
				"Source and copy revisions linked by Translation Review, with the source revision last reviewed for each updated passage.",
			),
		appearance: OsDocumentAppearanceSchema.optional().describe(
			"Shared document typeface and measure; omitted for the default sans, 700px presentation",
		),
		file: z
			.object({
				workspaceId: z.uuid(),
				resourceId: z.uuid(),
				extract: z
					.array(OsDocumentBlockSchema)
					.max(2_000)
					.optional()
					.describe(
						"Readable text of an uploaded spreadsheet, Word document or slide deck, kept to its start; omitted for other files and earlier uploads",
					),
			})
			.optional()
			.describe(
				"Workspace file to preview; access is checked independently on every read",
			),
		blocks: z.array(OsDocumentBlockSchema).max(OS_DOCUMENT_MAX_BLOCKS),
		richText: OsRichTextDocumentSchema.describe(
			"Rich interactive document body; blocks remain its semantic/headless projection",
		),
		suggested: OsRichTextDocumentSchema.nullable()
			.optional()
			.describe(
				"The same body with the changes people suggested and nobody accepted or refused yet. richText never holds them. Omit it when writing: open suggestions are kept",
			),
	}),
	z.object({
		kind: z.literal("sheet"),
		columns: z.array(z.string().min(1).max(200)).max(OS_SHEET_MAX_COLUMNS),
		rows: z
			.array(z.array(OsSheetCellSchema).max(OS_SHEET_MAX_COLUMNS))
			.max(OS_SHEET_MAX_ROWS),
		workbook: OsWorkbookSchema.describe(
			"Multi-sheet workbook state; columns/rows mirror the active sheet for compatibility",
		),
	}),
	z.object({
		kind: z.literal("presentation"),
		slides: z.array(OsPresentationSlideSchema).max(OS_DECK_MAX_SLIDES),
		deck: OsPresentationDeckSchema.describe(
			"Visual 1200x675 slide canvas; slides remain its semantic/headless projection",
		),
	}),
	z.object({
		kind: z.literal("video"),
		renderId: z
			.uuid()
			.describe(
				"Id of a completed historical video render, served through the authenticated media route",
			),
		mimeType: z.literal("video/mp4"),
		caption: z
			.string()
			.max(2_000)
			.optional()
			.describe("Optional human-readable context for the rendered video"),
		delivery: z
			.object({
				status: z.enum(["candidate", "approved", "rejected"]),
				verdict: z
					.enum(["pass", "revise", "reject"])
					.optional()
					.describe("Absent until an independent quality verdict exists"),
				score: z
					.number()
					.min(0)
					.max(100)
					.optional()
					.describe(
						"Absent when the quality gate did not emit a numeric score",
					),
				productRef: z
					.string()
					.max(300)
					.optional()
					.describe(
						"Absent for video outputs that are not tied to one product SKU",
					),
			})
			.strict()
			.optional()
			.describe(
				"Explicit quality-gate state; only approved videos are official deliverables",
			),
	}),
]);

/**
 * Body accepted when an output is created or revised.
 *
 * Same shape as `OsOutputContentSchema`, but a document body refuses keys it
 * does not know. The lenient schema would strip them, so a body such as
 * `{ kind: "document", blocks: [], markdown: "..." }`, or rich text with
 * `children` instead of `content`, used to be stored as an empty document with
 * no error. Stored revisions are still read with the lenient schema.
 *
 * A document may be sent as `richText` alone: the server always rebuilds
 * `blocks` from rich text, so requiring an empty `blocks` beside it only
 * refused a complete body.
 */
const [
	OsDocumentContentSchema,
	OsSheetContentSchema,
	OsPresentationContentSchema,
	...OsOtherOutputContentSchemas
] = OsOutputContentSchema.options;
export const OsOutputContentInputSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		...OsDocumentContentSchema.shape,
		blocks: OsDocumentContentSchema.shape.blocks
			.default([])
			.describe(
				"Document body as typed blocks. May be left out when richText is sent: blocks are then rebuilt from it.",
			),
		richText: z
			.strictObject(OsRichTextDocumentSchema.shape)
			.optional()
			.describe(
				"Rich interactive document body; blocks remain its semantic/headless projection",
			),
		parseMarkdown: z
			.literal(false)
			.optional()
			.describe(
				"Keep supplied rich text verbatim instead of interpreting Markdown in its paragraphs.",
			),
	}),
	OsSheetContentSchema.extend({
		columns: OsSheetContentSchema.shape.columns.describe(
			"Column labels above the grid. They do not occupy row 1.",
		),
		rows: OsSheetContentSchema.shape.rows.describe(
			"The first array is grid row 1 (A1, B1, …). Use strings starting with = for formulas. A total in B4 over rows 1–3 is =SUM(B1:B3); never include the formula cell in its own range.",
		),
		workbook: OsWorkbookSchema.optional().describe(
			"Multi-sheet workbook state; rebuilt from columns/rows when omitted",
		),
	}),
	OsPresentationContentSchema.extend({
		deck: OsPresentationDeckSchema.optional().describe(
			"Visual 1200x675 slide canvas; rebuilt from the slide outline when omitted",
		),
	}),
	...OsOtherOutputContentSchemas,
]);

/** A document kept to make others from. */
export const OsOutputSavedAsSchema = z.enum(["look", "template"]);

/** A saved look or template, with what an author needs to use it. */
export const OsSavedDocumentSchema = z.object({
	id: z.string(),
	title: z.string(),
	savedAs: OsOutputSavedAsSchema,
	fields: z
		.array(z.object({ name: z.string(), kind: z.enum(DOCUMENT_FIELD_KINDS) }))
		.describe("What a template asks for; empty for a look"),
});

/** A Tedix OS output: a durable, revisioned deliverable. */
export const OsOutputFolderArchiveSchema = z.object({
	id: z.uuid(),
	path: z.string(),
});

export const OsOutputSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	workspaceId: z
		.string()
		.nullable()
		.describe(
			"Optional workspace grouping context (no FK — outputs are durable deliverables that outlive workspace lifecycle); null for org-level outputs",
		),
	kind: OsOutputKindSchema,
	title: z.string(),
	status: OsOutputStatusSchema,
	currentRevisionId: z
		.string()
		.uuid()
		.describe(
			"Latest revision id, maintained by the revision write batch (plain text, no FK); always set — creation writes revision 1",
		),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	folderArchive: OsOutputFolderArchiveSchema.nullable().optional(),
	pinnedAt: z
		.string()
		.nullable()
		.optional()
		.describe(
			"When the file was pinned inside its workspace; null for unpinned files, and absent on rows served by a storage version that predates workspace organization",
		),
	savedAs: OsOutputSavedAsSchema.nullable()
		.optional()
		.describe(
			"Set for a document kept to make others from: a company's look or a template with fields",
		),
	folderPath: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Folder-like grouping inside the workspace (slash-separated); null for the workspace root, and absent on rows served by a storage version that predates workspace organization",
		),
});

/**
 * Which skill run authored an output revision. Carries no FK and is never
 * inferred from the caller principal: it is only ever the lineage the workflow
 * bridge forwarded. The referenced run or skill may have been pruned, so
 * readers must render an orphaned id gracefully.
 */
export const OsOutputProducerSchema = z.object({
	skillRunId: z.string(),
	skillId: z
		.string()
		.nullable()
		.describe("Owning skill; null when only the run id was forwarded"),
});

/** One immutable output revision; `revision` is a per-output 1-based counter. */
export const OsOutputRevisionSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	outputId: z.string().uuid(),
	revision: z.number().int().positive(),
	content: OsOutputContentSchema,
	versionName: z
		.string()
		.optional()
		.describe("Name given to a saved Sheet version"),
	note: z
		.string()
		.nullable()
		.describe(
			"Optional revision message describing the edit; null when none was given",
		),
	producedBy: OsOutputProducerSchema.nullable().describe(
		"Skill run that authored this revision; null for a human-authored revision and for every revision written before producer lineage was recorded",
	),
	accessEnvelope: OsDerivedAccessEnvelopeSchema.nullable().describe(
		"Immutable source-derived viewer requirements; null means legacy or unverifiable provenance and must fail closed when shared",
	),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
});

/** Compact, inert library previews. No rich HTML, formulas, or image sources are returned. */
export const OsOutputLibraryPreviewSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z
			.literal("metadata")
			.describe("Content is loaded only when the output is opened"),
	}),
	z.object({
		kind: z.literal("unavailable"),
		reason: z.literal("source_access_unavailable"),
	}),
	z.object({
		kind: z.literal("document"),
		lines: z.array(z.string().max(240)).max(6),
		blockCount: z.number().int().nonnegative(),
	}),
	z.object({
		kind: z.literal("sheet"),
		columns: z.array(z.string().max(80)).max(6),
		rows: z.array(z.array(OsSheetCellSchema).max(6)).max(5),
		rowCount: z.number().int().nonnegative(),
		columnCount: z.number().int().nonnegative(),
		sheetCount: z.number().int().positive(),
	}),
	z.object({
		kind: z.literal("presentation"),
		title: z.string().max(300),
		bullets: z.array(z.string().max(240)).max(4),
		slideCount: z.number().int().nonnegative(),
	}),
	z.object({
		kind: z.literal("video"),
		mimeType: z.literal("video/mp4"),
		caption: z
			.string()
			.max(240)
			.optional()
			.describe("Omitted when the video output has no authored caption"),
		delivery: z
			.object({
				status: z.enum(["candidate", "approved", "rejected"]),
				verdict: z
					.enum(["pass", "revise", "reject"])
					.optional()
					.describe("Absent until an independent quality verdict exists"),
				score: z
					.number()
					.min(0)
					.max(100)
					.optional()
					.describe(
						"Absent when the quality gate did not emit a numeric score",
					),
			})
			.strict()
			.optional()
			.describe(
				"Absent for legacy video outputs that predate explicit delivery-state publication",
			),
	}),
]);

export type OsOutputKind = z.infer<typeof OsOutputKindSchema>;
export type OsOutputStatus = z.infer<typeof OsOutputStatusSchema>;
export type OsOutputExportFormat = z.infer<typeof OsOutputExportFormatSchema>;
export type OsOutputContent = z.infer<typeof OsOutputContentSchema>;
export type OsOutputContentInput = z.input<typeof OsOutputContentInputSchema>;
export type OsOutput = z.infer<typeof OsOutputSchema>;
export type OsOutputRevision = z.infer<typeof OsOutputRevisionSchema>;
export type OsOutputLibraryPreview = z.infer<
	typeof OsOutputLibraryPreviewSchema
>;
export type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;
export type SheetContent = Extract<OsOutputContent, { kind: "sheet" }>;
export type PresentationContent = Extract<
	OsOutputContent,
	{ kind: "presentation" }
>;
