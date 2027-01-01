import * as z from "zod";
import { FactoryCardPendingRevisionSchema } from "./card-revisions";
import {
	OsOutputContentInputSchema,
	OsOutputRevisionSchema,
	OsOutputSavedAsSchema,
	OsOutputSchema,
} from "./os-output-content";
import {
	OsSheetCellSchema,
	SheetHistoryCellSchema,
	SheetRangeRecoverySchema,
} from "./os-output-workbook";
import { outputIdInput } from "./os-workspace-procedure-schemas";
import { documentTranslationInput } from "./os-document-translation";

/** What a copy of a document may change. */
export const duplicateDocumentInput = {
	translation: documentTranslationInput
		.optional()
		.describe(
			"Make an English copy from reviewed replacement text. Read the saved document's richText in order first. Keep numbers, dates, amounts and named terms as written. Supply only after review; this operation never calls a model.",
		),
	fields: z
		.record(z.string().max(60), z.string().max(2_000))
		.optional()
		.describe(
			'Values for the fields of a template by name, such as { Customer: "Example Ltd", "Offer date": "29 December 2026" }',
		),
	lookOutputId: z
		.uuid()
		.optional()
		.describe(
			"Saved look for the copy, from savedAs=look; omit to keep the look of the original",
		),
	savedAs: OsOutputSavedAsSchema.optional().describe(
		"Keep the copy for new documents: template keeps the text with fields written as {{Name}} or {{Name|date}} (kinds text, lines, date, number); look keeps only letterhead, footer, fonts, colors and margins",
	),
};

export const outputHistoryInput = z.strictObject({
	outputId: z.uuid(),
	previewSheetRestore: SheetRangeRecoverySchema.optional().describe(
		"Preview restoring saved values in a selected range. Shows each replacement and the current revision to pass as expectedRevision to set_os_sheet_range with restoreFrom. Use on its own with outputId.",
	),
	cell: SheetHistoryCellSchema.optional().describe(
		"Project this sheet tab and cell address in each saved version, with its value, formula, author and time.",
	),
	beforeRevision: z.coerce.number().int().positive().optional(),
	namedOnly: z
		.union([z.boolean(), z.stringbool()])
		.optional()
		.describe(
			"List only named Sheet versions, including versions beyond the first page of autosaves.",
		),
	revision: z.coerce.number().int().positive().optional(),
	revisionId: z
		.uuid()
		.optional()
		.describe("Immutable revision cited in Work or a decision"),
});

export const outputHistoryResult = z.strictObject({
	sheetRestore: z
		.strictObject({
			expectedRevision: z.number().int().positive(),
			cells: z.array(
				z.strictObject({
					row: z.number().int().nonnegative(),
					column: z.number().int().nonnegative(),
					currentInput: z.string(),
					currentValue: OsSheetCellSchema,
					restoredValue: OsSheetCellSchema,
				}),
			),
		})
		.optional(),
	revisions: z.array(
		OsOutputRevisionSchema.extend({
			content: OsOutputRevisionSchema.shape.content
				.optional()
				.describe(
					"Present for an exact revision request; history pages contain metadata only",
				),
			cell: z
				.strictObject({
					input: z.string(),
					value: OsSheetCellSchema,
					display: z.string(),
					formula: z.boolean(),
				})
				.nullable()
				.optional()
				.describe(
					"With a cell selection, the saved cell at that address. Null means the tab did not exist.",
				),
			savedBy: z
				.strictObject({
					through: z.literal("share_link"),
					name: z.string().nullable(),
					email: z.string(),
				})
				.optional()
				.describe(
					"Present when someone invited by email saved this version through a share link: the email they confirmed and, when they are also a member of the organization, their name. Absent for every other version, and when the link has since been deleted.",
				),
			author: z
				.strictObject({
					name: z.string(),
					self: z.boolean(),
				})
				.optional()
				.describe(
					"Present when a person, a tedi or an identified agent saved this version and is still known: their name, or the email of a person who has set no name, and whether they are the caller. Absent for versions an automation saved.",
				),
			throughAgent: z
				.literal(true)
				.optional()
				.describe(
					"The workspace agent wrote this version in a chat, for the person named as its author.",
				),
		}),
	),
	nextBeforeRevision: z.number().int().positive().nullable(),
	pending: z.array(FactoryCardPendingRevisionSchema),
	canNameVersions: z.boolean().optional().describe("Present for Sheets"),
});

export const reviseOutputInput = outputIdInput.extend({
	content: z.union([
		OsOutputContentInputSchema,
		z.string().max(200_000).describe("Document Markdown"),
	]),
	note: z.string().max(2_000).optional().describe("Revision note"),
	expectedRevisionId: z
		.string()
		.uuid()
		.optional()
		.describe("Last-read revision ID. A mismatch returns CONFLICT."),
	reviewedRevisionId: z
		.uuid()
		.optional()
		.describe(
			"Earlier revision of this document in a comparison. A signed-in person supplies this with expectedRevisionId and a decision note. Keeps the source access checks and records the note even if no text changed.",
		),
	expectedWorkspaceId: z
		.uuid()
		.optional()
		.describe("Require this workspace while saving"),
	expectedRevision: z
		.number()
		.int()
		.positive()
		.optional()
		.describe("Revision number the caller last read"),
});

export const reviseOutputResult = z.object({
	status: z
		.enum(["saved", "unchanged"])
		.describe(
			"saved returns a new revision. unchanged returns the existing revision and saves no note.",
		),
	output: OsOutputSchema,
	revision: OsOutputRevisionSchema,
});
