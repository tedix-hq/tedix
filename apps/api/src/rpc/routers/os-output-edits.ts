import { requireSavableText } from "../../lib/savable-text";
import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import {
	applyPresentationPatch,
	savedPresentationLook,
} from "@tedix/api-contract/utils/presentation-patch";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import { withDocumentLook } from "@tedix/api-contract/utils/os-document-template";
import { applyDocumentBlockPatch } from "@tedix/api-contract/utils/document-patch";
import {
	applySheetRange,
	SheetSourceEditError,
} from "@tedix/api-contract/utils/sheet-range";
import {
	applySheetColumnConversion,
	SheetConversionError,
} from "@tedix/api-contract/utils/sheet-column-conversion";
import { editSheetVisibility } from "@tedix/api-contract/utils/workbook-visibility";
import { projectWorkbook } from "@tedix/api-contract/utils/workbook-literals";
import { SheetChoiceInputError } from "@tedix/api-contract/utils/sheet-choice-lists";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsOutputContent,
	OsOutputContentSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { readFullOutputRevision } from "../../services/workspace-output-revisions";
import { readOutputAsset } from "../../services/os-output-assets";
import { mapOsOutputRevisionRow } from "../../services/os-output-library";
import { saveSheetCellPatch } from "../../services/os-sheet-cell-patch";
import { authorNames } from "../../services/author-names";
import {
	osOutputChangesSince,
	saveOsOutputPatch,
} from "../../services/os-output-patch";
import {
	announceSuggestions,
	onlySuggests,
	suggesterOf,
	suggestForThread,
} from "../../services/suggested-changes";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import {
	queryDb,
	resolveCreator,
	resolveProducer,
} from "./workspace-request-context";
import {
	OS_OUTPUT_NOT_FOUND_MESSAGE,
	requireOutput,
	requireSharedOutput,
} from "./workspace-guards";
import { restoreSheetRange } from "./os-sheet-recovery";
import { readSavedLook } from "./os-document-look";
import { revisionConflict } from "./workspace-errors";
import {
	resolveAccessEnvelope,
	canReadDerivedRevision,
} from "./os-output-access";
import {
	outputSaveTiming,
	persistEditedOutputRevision,
	requireCurrentOutputRevision,
} from "./os-output-edit-revisions";

export {
	mergeStaleSave,
	requireCurrentOutputRevision,
} from "./os-output-edit-revisions";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

export const outputsPatch = authorOs.outputs.patch.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		// Suggesting a change is a remark on the file, like a comment.
		const need = input.suggesting ? "comment" : "edit";
		const output = await requireSharedOutput(context, input.outputId, need);
		if (
			input.expectedWorkspaceId !== undefined &&
			input.expectedWorkspaceId !== output.workspaceId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This file moved to another workspace. Reopen it before saving.",
			);
		if (input.patch.kind !== output.kind)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The patch is for a ${input.patch.kind} but the output is a ${output.kind}`,
			);
		const me = input.suggesting
			? await suggesterOf(context, output.organizationId)
			: undefined;
		if (input.suggesting && !me)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a signed-in person can suggest changes this way",
			);
		return saveOsOutputPatch(queryDb(context), {
			check: me
				? async (before, after) => {
						if (!(await onlySuggests(before, after, me)))
							throw createError(
								ErrorCodes.FORBIDDEN,
								"You can suggest changes to this document, but not change its text or what others suggested",
							);
					}
				: undefined,
			async saved(before, after, revision) {
				const told = announceSuggestions(
					context,
					output,
					before,
					after,
					me ? undefined : revision,
				).catch((error: unknown) =>
					console.warn("suggested changes notice failed", {
						outputId: output.id,
						error: error instanceof Error ? error.name : "unknown",
					}),
				);
				if (context.waitUntil) context.waitUntil(told);
				else await told;
			},
			output,
			reloadOutput: () => requireSharedOutput(context, input.outputId, need),
			currentRevision: (row) => requireCurrentOutputRevision(context, row),
			canReadRevision: (revision) => canReadDerivedRevision(context, revision),
			baseRevision: input.baseRevision,
			patch: input.patch,
			restoreFromRevision: input.restoreFromRevision,
			autosave: input.autosave,
			liveSeq: input.liveSeq,
			note: input.note,
			expectedWorkspaceId: input.expectedWorkspaceId,
			creator: resolveCreator(context),
			producer: resolveProducer(context),
			accessEnvelope: await resolveAccessEnvelope(context),
		});
	},
);

export const outputsChanges = readOs.outputs.changes.handler(
	async ({ input, context }) => {
		const output = await requireSharedOutput(
			context,
			input.outputId,
			"comment",
		);
		const current = await requireCurrentOutputRevision(
			context,
			output,
			undefined,
			output.kind !== "sheet",
		);
		const authorType = current.createdByKind;
		const savedByName =
			output.kind === "sheet" &&
			input.sinceRevision + 1 === current.revision &&
			(authorType === "user" ||
				authorType === "tedi" ||
				authorType === "external_agent")
				? (
						await authorNames(context, output.organizationId, [
							{ authorType, authorId: current.createdById },
						])
					).get(current.createdById)
				: undefined;
		return osOutputChangesSince(queryDb(context), {
			output,
			current,
			savedByName,
			sinceRevision: input.sinceRevision,
			canReadRevision: (revision) => canReadDerivedRevision(context, revision),
		});
	},
);

export const outputsPatchSlides = authorOs.outputs.patchSlides.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const output = await requireOutput(context, input.outputId);
		if (output.kind !== "presentation") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`outputs.patchSlides edits presentations; this output is a ${output.kind}`,
			);
		}
		const base = await requireCurrentOutputRevision(context, output);
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== base.revision
		) {
			throw revisionConflict("Output", input.expectedRevision, base.revision);
		}
		const content = OsOutputContentSchema.parse(JSON.parse(base.content));
		if (content.kind !== "presentation") {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Presentation output carries a non-presentation current revision body",
			);
		}
		let look: ReturnType<typeof savedPresentationLook>;
		let sourceAccessEnvelope: string | null | undefined;
		if (input.lookOutputId) {
			if (!output.workspaceId || input.lookOutputId === output.id)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Use a saved look from the destination workspace",
				);
			const source = await requireOutput(
				context,
				input.lookOutputId,
				"outputs.read",
			);
			if (source.workspaceId !== output.workspaceId)
				throw createError(ErrorCodes.NOT_FOUND, OS_OUTPUT_NOT_FOUND_MESSAGE);
			if (source.kind === "presentation" && source.status === "active") {
				const revision = await requireCurrentOutputRevision(context, source);
				look = savedPresentationLook(JSON.parse(revision.content));
				sourceAccessEnvelope = revision.accessEnvelope;
			}
			if (!look)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Saved presentation look is unavailable",
				);
			if (look.logo && outputAssetDigest(look.logo.src)) {
				const src = await readOutputAsset(
					{
						organizationId: source.organizationId,
						outputId: source.id,
					},
					look.logo.src,
					context.env.R2_BUCKET,
				);
				if (!src)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"The saved look's logo is unavailable",
					);
				look.logo.src = src;
			}
		}
		let next: ReturnType<typeof applyPresentationPatch>;
		try {
			next = applyPresentationPatch(content, input.ops, look);
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				error instanceof Error ? error.message : "Invalid slide edits",
			);
		}
		const saved = await persistEditedOutputRevision(
			context,
			output,
			base,
			next.content,
			input.note,
			undefined,
			sourceAccessEnvelope,
		);
		return { ...saved, layoutWarnings: next.layoutWarnings };
	},
);

export const outputsPatchDocument = authorOs.outputs.patchDocument.handler(
	async ({ input, context }) => {
		const { lap, log } = outputSaveTiming();
		requireSavableText(input);
		const output = await requireOutput(context, input.outputId);
		lap("outputLookupMs");
		if (output.kind !== "document") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`outputs.patchDocument edits documents; this output is a ${output.kind}`,
			);
		}
		// Documents use the canonical stored body directly; only sheets need block hydration.
		const base = await requireCurrentOutputRevision(
			context,
			output,
			lap,
			false,
		);
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== base.revision
		) {
			throw revisionConflict("Output", input.expectedRevision, base.revision);
		}
		const content = OsOutputContentSchema.parse(JSON.parse(base.content));
		if (content.kind !== "document") {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Document output carries a non-document current revision body",
			);
		}
		const { ops, orientation, suggestForThread: threadId } = input;
		const { tediId } = context;
		if (threadId && !tediId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a tedi suggests changes for a comment thread",
			);
		if (threadId && (input.lookOutputId || orientation || content.file))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only changes to the text of a document can be suggested",
			);
		if (!ops.length && !input.lookOutputId && !orientation)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Send ops, lookOutputId or orientation",
			);
		let next = content;
		try {
			if (ops.length) next = applyDocumentBlockPatch(content, ops);
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				error instanceof Error ? error.message : "Invalid document patch",
			);
		}
		if (threadId && tediId) {
			const suggested = await suggestForThread(
				context,
				{ organizationId: output.organizationId, tediId },
				threadId,
				content,
				next,
			);
			if (!suggested)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"This change can't be shown as a suggestion, such as one of formatting or one on text that already has a suggestion. Nothing was saved; say what you would change.",
				);
			next = suggested;
		}
		let lookAccess: string | null | undefined;
		if (input.lookOutputId) {
			const saved = await readSavedLook(
				context,
				input.lookOutputId,
				output.workspaceId,
			);
			next = withDocumentLook(next, saved.look);
			lookAccess = saved.accessEnvelope;
		}
		if (orientation)
			next = withDocumentLook(next, { ...next.appearance?.look, orientation });
		lap("editMs");
		const saved = await persistEditedOutputRevision(
			context,
			output,
			base,
			next,
			input.note,
			// Keep the room acknowledgement in the request. The room can accept
			// the notice while its response to a deferred fetch still times out.
			{ lap },
			lookAccess,
		);
		log("os_output_document_patched");
		return saved;
	},
);

export const outputsSetSheetRange = authorOs.outputs.setSheetRange.handler(
	async ({ input, context }) => {
		const { lap, log } = outputSaveTiming();
		requireSavableText(input);
		if (
			!input.restoreFrom &&
			!input.cells.length &&
			!input.choiceList &&
			!input.visibility &&
			!input.convert &&
			input.source === undefined
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Send cells, a cell source, a list of choices, a visibility change or a column to convert.",
			);
		if (
			(input.choiceList ||
				input.visibility ||
				input.convert ||
				input.source !== undefined) &&
			input.expectedRevision === undefined
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Send the expected revision when changing a cell source, a list of choices, visibility or converting a column.",
			);
		if (
			input.convert &&
			(input.cells.length ||
				input.choiceList ||
				input.visibility ||
				input.source !== undefined)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Converting a column cannot be combined with cells, a source, a list of choices or visibility.",
			);
		if (
			input.source !== undefined &&
			(input.cells.length > 1 || (input.cells[0]?.length ?? 0) > 1)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A source edit targets one cell.",
			);
		const { startRow, startColumn } = input;
		const output = await requireOutput(
			context,
			input.outputId,
			input.restoreFrom ? undefined : "outputs.write",
		);
		lap("outputLookupMs");
		if (output.kind !== "sheet") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`outputs.setSheetRange edits sheets; this output is a ${output.kind}`,
			);
		}
		if (
			input.expectedWorkspaceId &&
			input.expectedWorkspaceId !== output.workspaceId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This file moved to another workspace. Reopen it before saving.",
			);
		if (input.restoreFrom) {
			if (
				input.expectedRevision === undefined ||
				input.cells.length ||
				input.choiceList ||
				input.visibility ||
				input.convert ||
				input.source !== undefined
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Send the preview's expected revision and restore the range separately from other edits.",
				);
			return restoreSheetRange(
				context,
				output,
				input.restoreFrom,
				input.expectedRevision,
			);
		}
		const blockSave =
			!input.choiceList &&
			!input.visibility &&
			!input.convert &&
			input.source === undefined &&
			(await saveSheetCellPatch(
				queryDb(context),
				{
					output,
					reloadOutput: () =>
						requireOutput(context, input.outputId, "outputs.write"),
					currentRevision: (row) => requireCurrentOutputRevision(context, row),
					canReadRevision: (revision) =>
						canReadDerivedRevision(context, revision),
					baseRevision: input.expectedRevision ?? 0,
					patch: { kind: "sheet", ops: [] },
					note: input.note,
					creator: resolveCreator(context),
					producer: resolveProducer(context),
					accessEnvelope: await resolveAccessEnvelope(context),
				},
				input,
			));
		if (blockSave) {
			lap("saveMs");
			// Range callers retain the full response; editor patch saves return only a receipt.
			const revision = await readFullOutputRevision(queryDb(context), {
				organizationId: output.organizationId,
				workspaceId: output.workspaceId ?? undefined,
				revisionId: blockSave.revision.id,
			});
			if (!revision) throw new Error("Saved sheet revision is missing");
			lap("replyBodyMs");
			log("os_output_sheet_range_saved");
			return {
				output: blockSave.output,
				revision: mapOsOutputRevisionRow(revision),
			};
		}
		const base = await requireCurrentOutputRevision(context, output, lap);
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== base.revision
		) {
			throw revisionConflict("Output", input.expectedRevision, base.revision);
		}
		const content = OsOutputContentSchema.parse(JSON.parse(base.content));
		if (content.kind !== "sheet") {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Sheet output carries a non-sheet current revision body",
			);
		}
		if (input.convert) {
			let converted: ReturnType<typeof applySheetColumnConversion>;
			try {
				converted = applySheetColumnConversion(content, input.convert);
			} catch (error) {
				if (!(error instanceof SheetConversionError)) throw error;
				throw createError(ErrorCodes.BAD_REQUEST, error.message);
			}
			const parsed = OsOutputContentSchema.safeParse(converted.content);
			if (!parsed.success)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`The converted sheet violates the content schema: ${parsed.error.issues[0]?.message ?? "invalid"}`,
				);
			lap("editMs");
			const saved = await persistEditedOutputRevision(
				context,
				output,
				base,
				parsed.data,
				input.note,
				{ lap, waitUntil: context.waitUntil },
			);
			log("os_output_sheet_range_saved");
			return { ...saved, conversion: converted.conversion };
		}
		const columnCount = content.columns.length;
		const width = Math.max(0, ...input.cells.map((row) => row.length));
		if (width && startColumn + width > columnCount) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The rectangle spans columns ${startColumn}..${startColumn + width - 1} but the sheet has ${columnCount} columns; columns are added by editors, not by range writes. Declare the column headers first with revise_os_output (content.columns), then write the cells`,
			);
		}
		const endRow = startRow + input.cells.length;
		if (input.cells.length && endRow > OS_SHEET_MAX_ROWS) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The rectangle ends at row ${endRow}, beyond the ${OS_SHEET_MAX_ROWS}-row sheet cap`,
			);
		}
		let updated;
		try {
			updated = applySheetRange(
				content,
				startRow,
				startColumn,
				input.cells,
				input.choiceList,
				input.source,
			);
		} catch (error) {
			if (!(
				error instanceof SheetChoiceInputError ||
				error instanceof SheetSourceEditError
			))
				throw error;
			throw createError(ErrorCodes.BAD_REQUEST, error.message);
		}
		if (input.visibility) {
			const { visibility } = input;
			const sheet = updated.workbook.sheets.find(
				(item) => item.id === visibility.sheetId,
			);
			if (
				!sheet ||
				(visibility.axis !== "sheet" && visibility.end < visibility.start)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Name an existing sheet and a valid range to hide or show.",
				);
			if (
				visibility.axis === "sheet" &&
				visibility.hidden &&
				!sheet.hidden &&
				!updated.workbook.sheets.some(
					(item) => item.id !== sheet.id && !item.hidden,
				)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"At least one sheet must stay visible.",
				);
			updated = projectWorkbook(
				editSheetVisibility(updated.workbook, visibility),
			);
		}
		const next = OsOutputContentSchema.safeParse(updated);
		if (!next.success) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The written sheet violates the content schema: ${next.error.issues[0]?.message ?? "invalid"}`,
			);
		}
		lap("editMs");
		const saved = await persistEditedOutputRevision(
			context,
			output,
			base,
			next.data,
			input.note,
			{ lap, waitUntil: context.waitUntil },
		);
		log("os_output_sheet_range_saved");
		return saved;
	},
);
