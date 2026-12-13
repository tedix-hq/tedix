import { getSkillRun } from "@tedix/db/queries/skill-runs";
import { type OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import {
	type OsDerivedAccessEnvelope,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { getOsGadgetExecutionByRunId } from "@tedix/db/queries/os-workspaces/executions";
import {
	getOsOutputRevision,
	migrateStoredOutputRevision,
} from "../../services/os-workspace-outputs";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import { mapOsOutputRevisionRow } from "../../services/os-output-library";
import { hydrateOutputRevision } from "../../services/os-output-revision-body-store";
import type { OsOutputRevisionMetadataRow } from "@tedix/db/queries/durable-sqlite/os-outputs";
import {
	authorizeDerivedOutputSources,
	parseDerivedAccessEnvelope,
} from "../../services/os-derived-resource-access";
import { EMPTY_OUTPUT_ACCESS_ENVELOPE } from "../../services/os-output-patch";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	OS_OUTPUT_NOT_FOUND_MESSAGE,
	queryDb,
	resolveProducer,
} from "./os-workspaces-shared";

const EMPTY_ACCESS_ENVELOPE = EMPTY_OUTPUT_ACCESS_ENVELOPE;

/**
 * Envelope for a revision authored by a governed run.
 *
 * The run row's `resourceAccessEnvelope` is where the API admits workspace
 * resource grants to a background run ("workflow params cannot establish
 * credential authority"), and every credential or resource release to that
 * run requires the envelope to name the source (`credentials-tedi`,
 * `os-workspace-resource-read-authority`). A run this organization knows
 * whose row carries no envelope, and whose Gadget execution carries none,
 * therefore drew on no workspace resource; its faithful envelope is the same
 * empty one a human author gets. Null stays reserved for an unverifiable
 * producer: a run id this organization and environment do not know, or an
 * envelope that no longer parses.
 */
async function resolveRunAccessEnvelope(
	context: BaseContext,
	input: { organizationId: string; skillRunId: string },
): Promise<string | null> {
	const execution = await getOsGadgetExecutionByRunId(queryDb(context), {
		organizationId: input.organizationId,
		runId: input.skillRunId,
	});
	const run = await getSkillRun(
		context.db,
		input.skillRunId,
		input.organizationId,
		context.env.ENVIRONMENT,
	);
	if (!run && !execution) return null;

	try {
		const rawEnvelope =
			run?.resourceAccessEnvelope ??
			(execution?.resourceAccessEnvelope
				? JSON.parse(execution.resourceAccessEnvelope)
				: null);
		if (!rawEnvelope) return run ? EMPTY_ACCESS_ENVELOPE : null;
		const parsed = OsDerivedAccessEnvelopeSchema.safeParse(rawEnvelope);
		return parsed.success ? JSON.stringify(parsed.data) : null;
	} catch {
		return null;
	}
}

export async function resolveAccessEnvelope(
	context: BaseContext,
): Promise<string | null> {
	const producer = resolveProducer(context);
	if (!producer.skillRunId) return EMPTY_ACCESS_ENVELOPE;
	return resolveRunAccessEnvelope(context, {
		organizationId: requireOrgId(context),
		skillRunId: producer.skillRunId,
	});
}

/**
 * The viewer requirements a stored revision carries. A revision written
 * before run-authored envelopes defaulted to empty holds null next to its
 * `skillRunId`; it is re-derived from the run exactly as a new write would be,
 * so a legacy row is readable precisely when the run it names admitted no
 * source the viewer must hold.
 */
export async function resolveRevisionAccessEnvelope(
	context: BaseContext,
	revision: Omit<OsOutputRevisionRow, "content">,
): Promise<OsDerivedAccessEnvelope | null> {
	const stored = parseDerivedAccessEnvelope(revision.accessEnvelope);
	if (stored || !revision.skillRunId) return stored;
	return parseDerivedAccessEnvelope(
		await resolveRunAccessEnvelope(context, {
			organizationId: revision.organizationId,
			skillRunId: revision.skillRunId,
		}),
	);
}

export async function canReadDerivedRevision(
	context: BaseContext,
	revision: Omit<OsOutputRevisionRow, "content">,
): Promise<boolean> {
	const accessEnvelope = await resolveRevisionAccessEnvelope(context, revision);
	return Boolean(
		accessEnvelope &&
		(await authorizeDerivedOutputSources(context, {
			organizationId: revision.organizationId,
			accessEnvelope,
		})),
	);
}

export async function requireDerivedRevisionAccess(
	context: BaseContext,
	revision: Omit<OsOutputRevisionRow, "content">,
): Promise<void> {
	if (!(await canReadDerivedRevision(context, revision))) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Output source access is unavailable",
		);
	}
}

/**
 * Reuse a caller-authorized inventory row; source access is still checked on
 * its revision. When an indexed revision row with an R2 pointer is supplied,
 * hydrate its immutable body directly from R2 without waking WorkspaceDO.
 */
export async function readVisibleOutputRevision(
	context: BaseContext,
	output: Pick<
		OsOutput,
		"id" | "organizationId" | "workspaceId" | "currentRevisionId"
	>,
	indexedRevision?: OsOutputRevisionMetadataRow,
) {
	if (output.organizationId !== requireOrgId(context) || !output.workspaceId)
		throw createError(ErrorCodes.NOT_FOUND, OS_OUTPUT_NOT_FOUND_MESSAGE);
	if (
		indexedRevision &&
		indexedRevision.organizationId === output.organizationId &&
		indexedRevision.outputId === output.id &&
		indexedRevision.id === output.currentRevisionId
	) {
		await requireDerivedRevisionAccess(context, indexedRevision);
		if (indexedRevision.bodyR2Key && indexedRevision.contentSha256) {
			const hydrated = await hydrateOutputRevision(
				await migrateStoredOutputRevision(
					queryDb(context),
					{ ...indexedRevision, content: "" },
					output.workspaceId,
					context.env?.R2_BUCKET,
				),
				context.env?.R2_BUCKET,
			);
			return mapOsOutputRevisionRow(hydrated);
		}
	}
	const currentRevision = await getOsOutputRevision(queryDb(context), {
		organizationId: output.organizationId,
		workspaceId: output.workspaceId,
		revisionId: output.currentRevisionId,
	});
	if (!currentRevision || currentRevision.outputId !== output.id) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"OS output current revision was not readable",
		);
	}
	await requireDerivedRevisionAccess(context, currentRevision);
	return mapOsOutputRevisionRow(currentRevision);
}
