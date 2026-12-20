import { requireSavableText } from "../../lib/savable-text";
import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import {
	applyPresentationPatch,
	projectPresentationDeck,
} from "@tedix/api-contract/utils/presentation-patch";
import { applyDocumentBlockPatch } from "@tedix/api-contract/utils/document-patch";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import { applySheetRange } from "@tedix/api-contract/utils/sheet-range";
import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsOutput,
	type OsOutputContent,
	type OsOutputRevision,
	OsOutputContentSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { listOsOutputRevisions } from "../../services/workspace-output-storage-reads";
import {
	createOsOutputRevision,
	getOsOutputRevision,
	getOsOutputRevisionByNumber,
	readStoredOutputRevision,
} from "../../services/workspace-output-revisions";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import {
	mapOsOutputRevisionRow,
	mapOsOutputRow,
} from "../../services/os-output-library";
import { saveSheetCellPatch } from "../../services/os-sheet-cell-patch";
import {
	osOutputChangesSince,
	saveOsOutputPatch,
} from "../../services/os-output-patch";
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
import { requireOutput } from "./workspace-guards";
import { revisionConflict } from "./workspace-errors";
import {
	resolveAccessEnvelope,
	canReadDerivedRevision,
	requireDerivedRevisionAccess,
} from "./os-output-access";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

/**
 * A save made from an older revision: merge it with what was saved since,
 * when both edited different parts. Returns null when the edits overlap or the
 * merge cannot be proven safe, and the caller answers with the usual conflict.
 * The current revision must carry the same source requirements as this write,
 * so a merge never moves content out from behind a stricter access check.
 */
export async function mergeStaleSave(
	context: BaseContext,
	output: OsOutputRow,
	current: OsOutputRevisionRow,
	startedFrom: number,
	mine: OsOutputContent,
	accessEnvelope: string | null,
): Promise<OsOutputContent | null> {
	if (current.accessEnvelope !== accessEnvelope) return null;
	const started = await getOsOutputRevisionByNumber(queryDb(context), {
		organizationId: output.organizationId,
		outputId: output.id,
		revision: startedFrom,
	});
	if (!started || !(await canReadDerivedRevision(context, started)))
		return null;
	const base = parseStoredContent(started.content);
	const theirs = parseStoredContent(current.content);
	if (!base || !theirs) return null;
	const merged = mergeOutputContent(base, mine, theirs, {
		documentBlocks: blocksFromRichText,
		presentationSlides: projectPresentationDeck,
	});
	if (!merged.ok) return null;
	const checked = OsOutputContentSchema.safeParse(merged.content);
	return checked.success ? checked.data : null;
}

/** Stored revision content, or null when it is not valid output JSON. */
function parseStoredContent(content: string): OsOutputContent | null {
	let raw: unknown;
	try {
		raw = JSON.parse(content);
	} catch {
		return null;
	}
	const parsed = OsOutputContentSchema.safeParse(raw);
	return parsed.success ? parsed.data : null;
}

/** Load the revision an output's current pointer names, or fail loudly. */
export async function requireCurrentOutputRevision(
	context: BaseContext,
	output: OsOutputRow,
	lap?: (stage: string) => void,
	readBody = true,
): Promise<OsOutputRevisionRow> {
	const revision = output.currentRevisionId
		? await (readBody ? getOsOutputRevision : readStoredOutputRevision)(
				queryDb(context),
				{
					organizationId: output.organizationId,
					workspaceId: output.workspaceId ?? undefined,
					revisionId: output.currentRevisionId,
				},
				undefined,
				lap,
			)
		: undefined;
	lap?.("loadBodyMs");
	if (!revision) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"OS output current revision was not readable",
		);
	}
	await requireDerivedRevisionAccess(context, revision);
	lap?.("readAccessMs");
	return revision;
}

/**
 * Persist a server-side-edited body as the next revision. The edit was applied
 * against `baseRevision`'s content, so the write is always CAS-fenced on it —
 * even when the caller sent no expectedRevision, a concurrent revision write
 * loses the swap instead of silently dropping that write's content.
 */
async function persistEditedOutputRevision(
	context: BaseContext,
	output: OsOutputRow,
	baseRevision: OsOutputRevisionRow,
	content: OsOutputContent,
	note: string | undefined,
	timing?: Parameters<typeof createOsOutputRevision>[4],
): Promise<{ output: OsOutput; revision: OsOutputRevision }> {
	const creator = resolveCreator(context);
	const accessEnvelope = await resolveAccessEnvelope(context);
	timing?.lap("writeAccessMs");
	const db = queryDb(context);
	const result = await createOsOutputRevision(
		db,
		{
			id: crypto.randomUUID(),
			organizationId: output.organizationId,
			outputId: output.id,
			content: JSON.stringify(content),
			note: note ?? null,
			createdByKind: creator.kind,
			createdById: creator.id,
			...resolveProducer(context),
			accessEnvelope,
			expectedRevision: baseRevision.revision,
		},
		context.env.R2_BUCKET,
		baseRevision,
		timing,
	);
	if (!result.ok) {
		if (result.reason === "output_not_found") {
			throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		}
		const [latest] = await listOsOutputRevisions(
			db,
			{ organizationId: output.organizationId, outputId: output.id },
			{ limit: 1 },
		);
		throw revisionConflict(
			"Output",
			baseRevision.revision,
			latest?.revision ?? null,
		);
	}
	return {
		output: mapOsOutputRow(result.output ?? output),
		revision: mapOsOutputRevisionRow(result.revision),
	};
}

export const outputsPatch = authorOs.outputs.patch.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const output = await requireOutput(context, input.outputId);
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
		return saveOsOutputPatch(queryDb(context), {
			output,
			reloadOutput: () => requireOutput(context, input.outputId),
			currentRevision: (row) => requireCurrentOutputRevision(context, row),
			canReadRevision: (revision) => canReadDerivedRevision(context, revision),
			baseRevision: input.baseRevision,
			patch: input.patch,
			autosave: input.autosave,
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
		const output = await requireOutput(context, input.outputId);
		return osOutputChangesSince(queryDb(context), {
			output,
			current: await requireCurrentOutputRevision(
				context,
				output,
				undefined,
				output.kind !== "sheet",
			),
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
		let next: Extract<OsOutputContent, { kind: "presentation" }>;
		try {
			next = applyPresentationPatch(content, input.ops);
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				error instanceof Error ? error.message : "Invalid slide edits",
			);
		}
		return persistEditedOutputRevision(context, output, base, next, input.note);
	},
);

function outputSaveTiming() {
	const start = performance.now();
	let mark = start;
	const durations: Record<string, number> = {};
	return {
		lap(stage: string) {
			const now = performance.now();
			durations[stage] = Math.round(now - mark);
			mark = now;
		},
		log(event: string) {
			console.info({
				event,
				...durations,
				handlerMs: Math.round(performance.now() - start),
			});
		},
	};
}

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
		let next: Extract<OsOutputContent, { kind: "document" }>;
		try {
			next = applyDocumentBlockPatch(content, input.ops);
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				error instanceof Error ? error.message : "Invalid document patch",
			);
		}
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
		);
		log("os_output_document_patched");
		return saved;
	},
);

export const outputsSetSheetRange = authorOs.outputs.setSheetRange.handler(
	async ({ input, context }) => {
		const { lap, log } = outputSaveTiming();
		requireSavableText(input);
		const output = await requireOutput(
			context,
			input.outputId,
			"outputs.write",
		);
		lap("outputLookupMs");
		if (output.kind !== "sheet") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`outputs.setSheetRange edits sheets; this output is a ${output.kind}`,
			);
		}
		const blockSave = await saveSheetCellPatch(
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
		);
		if (blockSave) {
			lap("saveMs");
			// Range callers retain the full response; editor patch saves return only a receipt.
			const revision = await getOsOutputRevision(queryDb(context), {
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
		const columnCount = content.columns.length;
		const width = Math.max(...input.cells.map((row) => row.length));
		if (input.startColumn + width > columnCount) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The rectangle spans columns ${input.startColumn}..${input.startColumn + width - 1} but the sheet has ${columnCount} columns; columns are added by editors, not by range writes. Declare the column headers first with revise_os_output (content.columns), then write the cells`,
			);
		}
		const endRow = input.startRow + input.cells.length;
		if (endRow > OS_SHEET_MAX_ROWS) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The rectangle ends at row ${endRow}, beyond the ${OS_SHEET_MAX_ROWS}-row sheet cap`,
			);
		}
		const next = OsOutputContentSchema.safeParse(
			applySheetRange(content, input.startRow, input.startColumn, input.cells),
		);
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
