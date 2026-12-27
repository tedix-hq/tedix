import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import {
	type OsDerivedAccessEnvelope,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { getOsGadgetExecutionByRunId } from "@tedix/db/queries/os-workspaces/executions";
import {
	getOsOutputRevision,
	migrateStoredOutputRevision,
} from "../../services/workspace-output-revisions";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import { listWorkspaceOutputIndexRevisionAccess } from "@tedix/db/queries/workspace-feed/read";
import { workspaceIdOfFeedScope } from "@tedix/api-contract/schemas/workspace-feed";
import { getOsOutputRevision as getStoredOutputRevision } from "../../services/workspace-output-storage-reads";
import { mapOsOutputRevisionRow } from "../../services/os-output-library";
import { hydrateOutputRevision } from "../../services/os-output-revision-body-store";
import type { OsOutputRevisionMetadataRow } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import {
	authorizeDerivedOutputSources,
	parseDerivedAccessEnvelope,
} from "../../services/os-derived-resource-access";
import { EMPTY_OUTPUT_ACCESS_ENVELOPE } from "../../services/os-output-patch";
import { requireOrgId } from "../org-scope";
import {
	type BaseContext,
	createError,
	createErrorWithData,
	ErrorCodes,
} from "../orpc";
import { OS_OUTPUT_NOT_FOUND_MESSAGE } from "./workspace-guards";
import { queryDb, resolveProducer } from "./workspace-request-context";

const EMPTY_ACCESS_ENVELOPE = EMPTY_OUTPUT_ACCESS_ENVELOPE;
const OUTPUT_NOT_SHARED_MESSAGE =
	"This Output is not shared with you. Ask the workspace owner to grant access to its source resources or share an accessible copy. Retry only after access changes.";
type RevisionAccess = Pick<
	OsOutputRevisionRow,
	"organizationId" | "accessEnvelope" | "skillRunId"
>;

/**
 * Envelope for a revision authored by a governed run.
 *
 * The run row's `resourceAccessEnvelope` is where the API admits workspace
 * resource grants to a background run ("workflow params cannot establish
 * credential authority"), and every credential or resource release to that
 * run requires the envelope to name the source (`tedi-token`,
 * `os-workspace-resource-read-authority`). A run this organization knows
 * whose row carries no envelope, and whose Gadget execution carries none,
 * therefore drew on no workspace resource; its faithful envelope is the same
 * empty one a human author gets. Null stays reserved for an unverifiable
 * producer: a run id this organization and environment do not know, or an
 * envelope that no longer parses.
 */
export async function resolveRunAccessEnvelope(
	context: BaseContext,
	input: { organizationId: string; skillRunId: string },
): Promise<string | null> {
	const [execution, run] = await Promise.all([
		getOsGadgetExecutionByRunId(queryDb(context), {
			organizationId: input.organizationId,
			runId: input.skillRunId,
		}),
		getSkillRun(
			context.db,
			input.skillRunId,
			input.organizationId,
			context.env.ENVIRONMENT,
		),
	]);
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
	revision: RevisionAccess,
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
	revision: RevisionAccess,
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
	message = "Output source access is unavailable",
): Promise<void> {
	await requireDerivedRevisionsAccess(context, [revision], message);
}

/** Like `requireDerivedRevisionAccess`, checking each distinct source set once. */
export async function requireDerivedRevisionsAccess(
	context: BaseContext,
	revisions: Omit<OsOutputRevisionRow, "content">[],
	message = "Output source access is unavailable",
): Promise<void> {
	const distinct = new Map<string, RevisionAccess>();
	for (const revision of revisions) {
		const stored = parseDerivedAccessEnvelope(revision.accessEnvelope);
		const key = JSON.stringify(
			stored
				? [revision.organizationId, stored]
				: [revision.organizationId, null, revision.skillRunId],
		);
		if (!distinct.has(key)) distinct.set(key, revision);
	}
	for (const revision of distinct.values()) {
		if (!(await canReadDerivedRevision(context, revision))) {
			throw createErrorWithData(ErrorCodes.FORBIDDEN, message, {
				reason: "output_source_access",
				retryable: false,
			});
		}
	}
}

export async function filterReadableListedOutputs(
	context: BaseContext,
	organizationId: string,
	rows: OsOutputRow[],
): Promise<OsOutputRow[]> {
	const db = queryDb(context);
	const indexed = await listWorkspaceOutputIndexRevisionAccess(db, {
		organizationId,
		revisionIds: rows.flatMap((row) =>
			row.currentRevisionId ? [row.currentRevisionId] : [],
		),
	});
	const byRevision = new Map(
		indexed.map((revision) => [revision.id, revision]),
	);
	const readable = await Promise.all(
		rows.map(async (row) => {
			const { currentRevisionId, workspaceId } = row;
			if (!currentRevisionId || !workspaceId) return false;
			const projected = byRevision.get(currentRevisionId);
			// A workspace list can see a committed revision before the index does.
			const revision =
				projected?.outputId === row.id &&
				workspaceIdOfFeedScope(projected.workspaceId) === workspaceId
					? projected
					: await getStoredOutputRevision(db, {
							organizationId,
							workspaceId,
							revisionId: currentRevisionId,
						});
			return (
				revision?.outputId === row.id &&
				(await canReadDerivedRevision(context, revision))
			);
		}),
	);
	return rows.filter((_, index) => readable[index]);
}

/**
 * Reuse a caller-authorized inventory row; source access is still checked on
 * its revision. When an indexed revision row with an R2 pointer is supplied,
 * hydrate its immutable body directly from R2 without waking WorkspaceDO.
 */
export async function readVisibleOutputRevision(
	context: BaseContext,
	output: Pick<
		OsOutputRow,
		"id" | "organizationId" | "workspaceId" | "currentRevisionId"
	>,
	indexedRevision?: OsOutputRevisionMetadataRow,
) {
	if (
		output.organizationId !== requireOrgId(context) ||
		!output.workspaceId ||
		!output.currentRevisionId
	)
		throw createError(ErrorCodes.NOT_FOUND, OS_OUTPUT_NOT_FOUND_MESSAGE);
	if (
		indexedRevision &&
		indexedRevision.organizationId === output.organizationId &&
		indexedRevision.outputId === output.id &&
		indexedRevision.id === output.currentRevisionId
	) {
		await requireDerivedRevisionAccess(
			context,
			indexedRevision,
			OUTPUT_NOT_SHARED_MESSAGE,
		);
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
	if (!currentRevision)
		throw createError(ErrorCodes.NOT_FOUND, OS_OUTPUT_NOT_FOUND_MESSAGE);
	if (currentRevision.outputId !== output.id) {
		console.warn("os_output_current_revision_mismatch", {
			outputId: output.id,
			revisionId: currentRevision.id,
			revisionOutputId: currentRevision.outputId,
		});
		throw createError(ErrorCodes.NOT_FOUND, OS_OUTPUT_NOT_FOUND_MESSAGE);
	}
	await requireDerivedRevisionAccess(
		context,
		currentRevision,
		OUTPUT_NOT_SHARED_MESSAGE,
	);
	return mapOsOutputRevisionRow(currentRevision);
}
