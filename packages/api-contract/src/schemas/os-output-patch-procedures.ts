import * as z from "zod";
import { OsCreatedByKindSchema } from "./os-collaboration";
import {
	OsOutputContentSchema,
	OsOutputRevisionSchema,
	OsOutputSchema,
} from "./os-output-content";
import {
	OsDocumentLookSchema,
	OsDocumentPatchOpSchema,
} from "./os-output-document";
import { OsOutputContentPatchSchema } from "./os-output-patch";
import {
	OsPresentationLayoutWarningSchema,
	OsPresentationPatchOpSchema,
} from "./os-output-presentation";
import {
	OsSheetVisibilityEditSchema,
	SheetRangeRecoverySchema,
	osSheetRangeEditFields,
} from "./os-output-workbook";
import { outputIdInput } from "./os-workspace-procedure-schemas";
import { CONVERSION_FORMATS } from "../utils/sheet-column-conversion";
import { OS_SHEET_MAX_COLUMNS } from "../utils/os-output-limits";
import { SheetCellSourceSchema } from "./os-sheet-source";

/** A patch save that touched parts someone else changed since its base. */
export const patchConflictErrors = {
	CONFLICT: {
		message: "Revision conflict",
		data: z
			.object({
				expectedRevision: z.number().int(),
				currentRevision: z.number().int().nullable(),
				parts: z
					.array(z.string())
					.optional()
					.describe(
						"The parts both sides changed, as paths such as /deck/slides/slide-2/elements/title/text or /workbook/sheets/sheet-1/rows/4/2/input",
					),
			})
			.optional(),
	},
} as const;

/** One stored revision named without its content. */
const OsOutputRevisionRefSchema = z.object({
	id: z.string().uuid(),
	revision: z.number().int().positive(),
	createdAt: z.string(),
});

export const patchOutputInput = outputIdInput.extend({
	baseRevision: z
		.number()
		.int()
		.positive()
		.describe(
			"The revision number the patch was made against: the one the caller read and edited",
		),
	patch: OsOutputContentPatchSchema,
	restoreFromRevision: z
		.number()
		.int()
		.positive()
		.optional()
		.describe(
			"For a targeted restore, the earlier revision of this file supplying the restored content. The caller must be able to read it, its source access carries forward, and the patch is refused if baseRevision is no longer current.",
		),
	autosave: z
		.boolean()
		.optional()
		.describe(
			"True when an editor saves by itself shortly after an edit, rather than because someone asked. Such revisions carry a fixed note, are grouped into one activity and audit entry per burst of editing, and may be thinned after 24 hours (one kept per person per ten minutes). Leave it out for a save a person or an agent means as a version.",
		),
	suggesting: z
		.boolean()
		.optional()
		.describe(
			"True to only add or take back the caller's own suggested changes in a document (its `suggested` body). Being allowed to comment on the file is then enough, and a patch that changes anything else is refused.",
		),
	liveSeq: z
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe(
			"Sent by an editor that shares the file live through the workspace room: the room's change number this content includes. Such content may already hold other people's saved text, so the save is refused as a conflict, never merged, when baseRevision is no longer current. Leave it out otherwise.",
		),
	expectedWorkspaceId: z
		.uuid()
		.optional()
		.describe("Require this workspace while saving"),
	note: z.string().max(2_000).optional().describe("Revision note"),
});

export const patchOutputResult = z.object({
	output: OsOutputSchema,
	revision: OsOutputRevisionRefSchema,
	mergedWith: z
		.number()
		.int()
		.positive()
		.nullable()
		.describe(
			"The newer revision this save was merged with; null when the base was still current",
		),
	continuesBurst: z
		.boolean()
		.describe(
			"True when this auto-save continued the caller's current burst of editing, so it added no activity or audit entry of its own",
		),
	catchUp: OsOutputContentPatchSchema.nullable().describe(
		"What the stored content has beyond the content the caller sent, as a patch against that content; null when they are the same",
	),
});

export const outputChangesInput = outputIdInput.extend({
	sinceRevision: z.coerce
		.number()
		.int()
		.positive()
		.describe("The revision number the caller holds"),
});

export const outputChangesResult = z.object({
	output: OsOutputSchema,
	revision: OsOutputRevisionRefSchema.extend({
		createdByKind: OsCreatedByKindSchema.optional().describe(
			"Who saved the current revision: a person (user) or an agent (tedi, external_agent, service). An open editor uses it to offer undo for an agent's change",
		),
		savedByName: z
			.string()
			.nullable()
			.optional()
			.describe(
				"The saver’s name when this change describes a single sheet revision and the viewer may see the name.",
			),
		byAgent: z
			.boolean()
			.optional()
			.describe(
				"True when an agent made the current revision: an agent saved it, or the workspace chat agent saved it on a person's behalf (createdByKind then stays user, who remains accountable). An open editor offers undo for an agent's change",
			),
	}),
	patch: OsOutputContentPatchSchema.nullable(),
	content: OsOutputContentSchema.optional().describe(
		"The whole current content, only when a patch from sinceRevision cannot be made",
	),
});

const editOutputFields = {
	note: z.string().max(2_000).optional().describe("Revision note"),
	expectedRevision: z
		.number()
		.int()
		.positive()
		.optional()
		.describe("Revision number the caller last read"),
};

export const patchDocumentInput = outputIdInput.extend({
	ops: z
		.array(OsDocumentPatchOpSchema)
		.max(100)
		.default([])
		.describe("May be left out when only the look changes"),
	lookOutputId: z
		.uuid()
		.optional()
		.describe(
			"Saved look from list_os_outputs with savedAs=look in this workspace. Replaces letterhead, footer, fonts, colors, margins and page orientation; the text stays.",
		),
	orientation: OsDocumentLookSchema.shape.orientation,
	suggestForThread: z
		.uuid()
		.optional()
		.describe(
			"For a tedi answering a comment: the comment's threadId. The ops are then not saved over the text; they appear in the document as suggestions under the tedi's name, which people accept or refuse. One call holds everything suggested for that thread: a later one replaces it. Only text can be suggested.",
		),
	...editOutputFields,
});

export const patchSlidesInput = outputIdInput.extend({
	ops: z.array(OsPresentationPatchOpSchema).min(1).max(100),
	lookOutputId: z
		.uuid()
		.optional()
		.describe(
			"Saved look from list_os_outputs with presentationLooks=true in this workspace. Use on the first edit to the empty destination; omit on later edits or when there is no saved look.",
		),
	...editOutputFields,
});

export const setSheetRangeInput = outputIdInput.extend({
	...osSheetRangeEditFields,
	restoreFrom: SheetRangeRecoverySchema.optional().describe(
		"Restore the exact range previewed with get_os_output_history and previewSheetRestore. Show the preview before applying it, pass the preview's expectedRevision, and send cells: [], startRow: 0 and startColumn: 0.",
	),
	expectedWorkspaceId: z
		.uuid()
		.optional()
		.describe("Require this workspace when restoring a sheet range."),
	source: SheetCellSourceSchema.nullable()
		.optional()
		.describe(
			"Set the original file version and location for a numeric cell, or pass null to remove it. Targets startRow/startColumn; pass expectedRevision and either cells: [] or one cell. Omit to keep the source on a corrected figure.",
		),
	visibility: OsSheetVisibilityEditSchema.optional().describe(
		"Hide or show a sheet by id, or an inclusive zero-based row or column range on that sheet. The last visible sheet cannot be hidden.",
	),
	convert: z
		.object({
			column: z
				.number()
				.int()
				.min(0)
				.max(OS_SHEET_MAX_COLUMNS - 1)
				.describe("Zero-based column holding the text to convert"),
			format: z
				.enum(CONVERSION_FORMATS)
				.describe(
					"How the text is written: de-DE (1.234,56), en-US (1,234.56), dmy, mdy or ymd for dates",
				),
			firstRowIsHeader: z
				.boolean()
				.default(false)
				.describe("True when row 1 holds column headings, not values"),
		})
		.optional()
		.describe(
			"Convert amounts or dates in one column the way the Clean up columns button does. Results, with the date format, go in a new column at the end; the source column stays. Send the expected revision, cells: [], startRow: 0 and startColumn: 0. Values that are not clear stay unchanged and come back in conversion.unchanged with their cell. Do not guess them: ask the person which reading is right.",
		),
	...editOutputFields,
});

export const editOutputResult = z.object({
	output: OsOutputSchema,
	revision: OsOutputRevisionSchema,
});

export const setSheetRangeResult = editOutputResult.extend({
	conversion: z
		.object({
			resultColumn: z.number().int().describe("Zero-based column written"),
			converted: z.number().int(),
			blank: z.number().int(),
			unchanged: z
				.array(
					z.object({
						cell: z.string().describe("The cell, such as B3"),
						text: z.string().describe("The original text, left in place"),
						reason: z.enum(["ambiguous", "invalid", "format", "leadingZero"]),
					}),
				)
				.describe(
					"Values left as entered because their reading is not clear. Name each cell to the person and ask which reading is right.",
				),
		})
		.optional(),
});

export const patchSlidesResult = editOutputResult.extend({
	layoutWarnings: z
		.array(OsPresentationLayoutWarningSchema)
		.describe(
			"Estimated text overflow and overlap after these edits, up to 40. Fix flagged slides and check the next result before calling the deck ready.",
		),
});
