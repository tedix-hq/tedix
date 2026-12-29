import {
	type OsOutput,
	type OsOutputContent,
	type OsOutputRevision,
	OsOutputContentSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import { projectPresentationDeck } from "@tedix/api-contract/utils/presentation-patch";
import { mergeOsOutputAccessEnvelopes } from "@tedix/db/utils/os-output-access-envelope";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import {
	mapOsOutputRevisionRow,
	mapOsOutputRow,
} from "../../services/os-output-library";
import {
	saveOutputRevision,
	readFullOutputRevision,
	readStoredOutputRevision,
} from "../../services/workspace-output-revisions";
import { listOsOutputRevisions } from "../../services/workspace-output-storage-reads";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	canReadDerivedRevision,
	requireDerivedRevisionAccess,
	resolveAccessEnvelope,
} from "./os-output-access";
import { revisionConflict } from "./workspace-errors";
import {
	queryDb,
	resolveCreator,
	resolveProducer,
} from "./workspace-request-context";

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
	const started = await readFullOutputRevision(queryDb(context), {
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
		? await (readBody ? readFullOutputRevision : readStoredOutputRevision)(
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
export async function persistEditedOutputRevision(
	context: BaseContext,
	output: OsOutputRow,
	baseRevision: OsOutputRevisionRow,
	content: OsOutputContent,
	note: string | undefined,
	timing?: Parameters<typeof saveOutputRevision>[4],
	sourceAccessEnvelope?: string | null,
): Promise<{ output: OsOutput; revision: OsOutputRevision }> {
	const creator = resolveCreator(context);
	const authorAccess = await resolveAccessEnvelope(context);
	const accessEnvelope =
		sourceAccessEnvelope === undefined
			? authorAccess
			: mergeOsOutputAccessEnvelopes(authorAccess, sourceAccessEnvelope);
	timing?.lap("writeAccessMs");
	const db = queryDb(context);
	const result = await saveOutputRevision(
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
		output: mapOsOutputRow(result.output),
		revision: mapOsOutputRevisionRow(result.revision),
	};
}

export function outputSaveTiming() {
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
