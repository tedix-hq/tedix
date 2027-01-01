import { requireSavableText } from "../lib/savable-text";
/**
 * Save part of a file as its next revision. One routine serves a signed-in
 * member and a share-link visitor allowed to edit: the caller says who is
 * saving and which stored revisions that person may read, and this applies
 * the patch, merges it with anything saved meanwhile, and writes it behind a
 * compare-and-swap on the revision it was built on.
 */
import { ORPCError } from "@orpc/server";
import type { OsOutputContentPatch } from "@tedix/api-contract/schemas/os-output-patch";
import type { OsCreatedByKind } from "@tedix/api-contract/schemas/os-collaboration";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import { continuesOutputAutosaveBurst } from "@tedix/api-contract/utils/os-output-autosave";
import { OS_OUTPUT_AUTOSAVE_NOTE } from "@tedix/api-contract/utils/os-output-limits";
import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import {
	applyOutputPatch,
	diffOutputContent,
	isSuggestionOnlyChange,
	OutputPatchError,
} from "@tedix/api-contract/utils/output-patch";
import { projectPresentationDeck } from "@tedix/api-contract/utils/presentation-patch";
import type { DbQueryClient } from "@tedix/db/query-client";
import { mergeOsOutputAccessEnvelopes } from "@tedix/db/utils/os-output-access-envelope";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import { createError, ErrorCodes } from "../rpc/orpc";
import { mapOsOutputRow } from "./os-output-library";
import {
	saveOutputRevision,
	readFullOutputRevision,
	readStoredOutputRevision,
} from "./workspace-output-revisions";
import { env } from "cloudflare:workers";
import { hydrateOutputRevision } from "./os-output-revision-body-store";
import {
	changedSheetRows,
	sheetBlockManifest,
} from "@tedix/workspace-feed/sheet-block-manifest";
import { readSheetBlocks } from "@tedix/workspace-feed/sheet-blocks";
import {
	readOutputRevisionRow,
	getOsOutput,
} from "./workspace-output-storage-reads";
import { saveSheetCellPatch } from "./os-sheet-cell-patch";

/** The access record of a file that carries no data from connected accounts. */
export const EMPTY_OUTPUT_ACCESS_ENVELOPE = JSON.stringify({
	version: 1,
	sources: [],
});

/** How the plain copies next to a rich body are rebuilt after a patch or merge. */
export const OUTPUT_PROJECTIONS = {
	documentBlocks: blocksFromRichText,
	presentationSlides: projectPresentationDeck,
};

/** Stored content as the editors hold it: the one canonical content shape. */
export function editableStoredContent(
	row: OsOutputRevisionRow,
): OsOutputContent {
	return OsOutputContentSchema.parse(JSON.parse(row.content));
}

/** Saves that lost the write to a concurrent save are applied again this often. */
const PATCH_WRITE_ATTEMPTS = 3;

export interface OsOutputPatchSave {
	/** The file as the caller's own access check loaded it. */
	output: OsOutputRow;
	/** Load the file again, behind the same access check, after a lost write. */
	reloadOutput: () => Promise<OsOutputRow>;
	/** The file's current revision, or a refusal when this caller may not read it. */
	currentRevision: (output: OsOutputRow) => Promise<OsOutputRevisionRow>;
	/** Whether this caller may read an earlier revision a merge would build on. */
	canReadRevision: (revision: OsOutputRevisionRow) => Promise<boolean>;
	baseRevision: number;
	patch: OsOutputContentPatch;
	restoreFromRevision?: number;
	autosave?: boolean;
	/** The live room state this content is, when it was edited in a room. */
	liveSeq?: number;
	note?: string | null;
	expectedWorkspaceId?: string;
	creator: { kind: OsCreatedByKind; id: string };
	producer: { skillRunId: string | null; skillId: string | null };
	accessEnvelope: string | null;
	/** Refuses, by throwing, a change this caller may not make. */
	check?: (before: OsOutputContent, after: OsOutputContent) => Promise<void>;
	/** Told what the file held before and after it was saved. */
	saved?: (
		before: OsOutputContent,
		after: OsOutputContent,
		revision: number,
	) => Promise<void>;
}

export async function saveOsOutputPatch(
	db: DbQueryClient,
	input: OsOutputPatchSave,
) {
	requireSavableText({ patch: input.patch, note: input.note });
	if (input.patch.kind === "sheet" && input.restoreFromRevision === undefined) {
		const saved = await saveSheetCellPatch(db, input);
		if (saved) return saved;
	}
	let output = input.output;
	const { creator, producer, accessEnvelope } = input;
	const conflict = (currentRevision: number | null, parts?: string[]) =>
		new ORPCError("CONFLICT", {
			message: parts?.length
				? "Someone else changed the same part of this file"
				: "Output revision compare-and-swap lost against a concurrent revision write",
			data: {
				expectedRevision: input.baseRevision,
				currentRevision,
				...(parts?.length ? { parts } : {}),
			},
		});
	let latest: number | null = null;
	for (let attempt = 0; attempt < PATCH_WRITE_ATTEMPTS; attempt++) {
		const current = await input.currentRevision(output);
		latest = current.revision;
		let saveAccess = accessEnvelope;
		if (input.restoreFromRevision !== undefined) {
			if (input.baseRevision !== current.revision)
				throw conflict(current.revision);
			if (input.restoreFromRevision >= current.revision || input.autosave)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"A targeted restore must name an earlier version and save explicitly.",
				);
			const source = await readOutputRevisionRow(db, {
				organizationId: output.organizationId,
				outputId: output.id,
				revision: input.restoreFromRevision,
			});
			if (!source || !(await input.canReadRevision(source)))
				throw createError(
					ErrorCodes.NOT_FOUND,
					"The earlier version is unavailable.",
				);
			saveAccess = mergeOsOutputAccessEnvelopes(
				mergeOsOutputAccessEnvelopes(accessEnvelope, current.accessEnvelope),
				source.accessEnvelope,
			);
		}
		if (input.baseRevision > current.revision) throw conflict(current.revision);
		const theirs = editableStoredContent(current);
		let base = theirs;
		if (input.baseRevision < current.revision) {
			// Text shared live is already in the content of everyone in the room,
			// so a merge here would add a colleague's saved lines a second time.
			// The tab learns from the room what that revision holds and saves again.
			if (input.liveSeq !== undefined) throw conflict(current.revision);
			// A merge never moves content out from behind a stricter access
			// check, and never builds on a revision this caller cannot read.
			if (current.accessEnvelope !== accessEnvelope)
				throw conflict(current.revision);
			const started = await readFullOutputRevision(db, {
				organizationId: output.organizationId,
				outputId: output.id,
				revision: input.baseRevision,
			});
			if (!started || !(await input.canReadRevision(started)))
				throw conflict(current.revision);
			base = editableStoredContent(started);
		}
		let mine: OsOutputContent;
		try {
			mine = applyOutputPatch(base, input.patch, OUTPUT_PROJECTIONS);
		} catch (error) {
			if (!(error instanceof OutputPatchError)) throw error;
			throw createError(ErrorCodes.BAD_REQUEST, error.message);
		}
		let next = mine;
		if (base !== theirs) {
			const merged = mergeOutputContent(base, mine, theirs, OUTPUT_PROJECTIONS);
			if (!merged.ok) throw conflict(current.revision, merged.conflicts);
			next = merged.content;
		}
		const checked = OsOutputContentSchema.safeParse(next);
		if (!checked.success) {
			const issue = checked.error.issues[0];
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The change does not fit this file: ${issue?.path.join("/") ?? ""} ${issue?.message ?? "invalid"}`.trim(),
			);
		}
		await input.check?.(theirs, checked.data);
		const suggestionsOnly = isSuggestionOnlyChange(theirs, checked.data);
		// An editor's own save a moment after an edit. It continues a burst
		// when the revision it builds on is the same person's auto-save from
		// a few minutes ago at most; anything else starts a new entry.
		const autosave = input.autosave === true;
		const note = autosave ? OS_OUTPUT_AUTOSAVE_NOTE : (input.note ?? null);
		const continuesBurst =
			autosave &&
			continuesOutputAutosaveBurst(current, {
				note,
				suggestionsOnly,
				createdByKind: creator.kind,
				createdById: creator.id,
				skillRunId: producer.skillRunId ?? null,
				createdAt: new Date().toISOString(),
			});
		const result = await saveOutputRevision(db, {
			id: crypto.randomUUID(),
			organizationId: output.organizationId,
			outputId: output.id,
			expectedWorkspaceId: input.expectedWorkspaceId,
			content: JSON.stringify(checked.data),
			note:
				base === theirs
					? note
					: `${note ?? "Saved"} · merged with revision ${current.revision}`,
			createdByKind: creator.kind,
			createdById: creator.id,
			...producer,
			accessEnvelope: saveAccess,
			suggestionsOnly: suggestionsOnly || undefined,
			expectedRevision: current.revision,
			liveSeq: input.liveSeq,
		});
		if (result.ok) {
			const advanced = await getOsOutput(db, {
				organizationId: output.organizationId,
				outputId: output.id,
			});
			// What is stored beyond what the caller sent: someone else's merged
			// changes, schema defaults, images moved out of the content.
			const stored = OsOutputContentSchema.parse(
				JSON.parse(result.revision.content),
			);
			await input.saved?.(theirs, stored, result.revision.revision);
			return {
				output: mapOsOutputRow(advanced ?? output),
				revision: {
					id: result.revision.id,
					revision: result.revision.revision,
					createdAt: result.revision.createdAt,
				},
				mergedWith: base === theirs ? null : current.revision,
				continuesBurst,
				catchUp: diffOutputContent(mine, stored),
			};
		}
		if (result.reason === "output_not_found")
			throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		// Someone saved between the read and the write: apply the patch again
		// on top of their revision.
		output = await input.reloadOutput();
	}
	throw conflict(latest);
}

/**
 * What changed in a file since a revision the caller holds: a patch when the
 * caller may read that revision, the whole current content otherwise.
 */
export async function osOutputChangesSince(
	db: DbQueryClient,
	input: {
		output: OsOutputRow;
		current: OsOutputRevisionRow;
		sinceRevision: number;
		savedByName?: string | null;
		canReadRevision: (revision: OsOutputRevisionRow) => Promise<boolean>;
		projectContent?: (content: OsOutputContent) => void;
	},
) {
	const { output, current } = input;
	const answer = {
		output: mapOsOutputRow(output),
		revision: {
			id: current.id,
			revision: current.revision,
			createdAt: current.createdAt,
			createdByKind: current.createdByKind,
			byAgent: current.createdByKind !== "user" || current.agentTurnId != null,
			savedByName: input.savedByName ?? null,
		},
	};
	if (input.sinceRevision >= current.revision)
		return { ...answer, patch: null };
	const manifest = sheetBlockManifest(current.content);
	if (manifest && !input.projectContent) {
		const started = await readOutputRevisionRow(db, {
			organizationId: output.organizationId,
			outputId: output.id,
			revision: input.sinceRevision,
		});
		if (started && (await input.canReadRevision(started))) {
			const stored = await readStoredOutputRevision(db, {
				organizationId: output.organizationId,
				workspaceId: output.workspaceId ?? undefined,
				revisionId: started.id,
			});
			const base = stored && sheetBlockManifest(stored.content);
			const changed = base && changedSheetRows(base, manifest);
			if (base && changed) {
				const [before, after] = await Promise.all([
					readSheetBlocks(env.R2_BUCKET, output.organizationId, base, changed),
					readSheetBlocks(
						env.R2_BUCKET,
						output.organizationId,
						manifest,
						changed,
					),
				]);
				return { ...answer, patch: diffOutputContent(before, after) };
			}
		}
	}
	const content = editableStoredContent(
		manifest ? await hydrateOutputRevision(current) : current,
	);
	input.projectContent?.(content);
	const started = await readFullOutputRevision(db, {
		organizationId: output.organizationId,
		outputId: output.id,
		revision: input.sinceRevision,
	});
	if (!started || !(await input.canReadRevision(started)))
		return { ...answer, patch: null, content };
	const since = editableStoredContent(started);
	input.projectContent?.(since);
	if (since.kind !== content.kind || content.kind === "video")
		return { ...answer, patch: null, content };
	return { ...answer, patch: diffOutputContent(since, content) };
}
