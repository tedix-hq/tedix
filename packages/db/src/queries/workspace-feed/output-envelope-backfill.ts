/**
 * Indexed Output revisions written before run-authored access envelopes: a
 * producing run next to a null envelope. Read and filled by the approved
 * backfill report.
 */
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workspaceOutputIndex } from "../../schema-pg/core";

export function listNullEnvelopeRunRevisions(db: DbQueryClient, limit: number) {
	return db
		.select({
			organizationId: workspaceOutputIndex.organizationId,
			workspaceId: workspaceOutputIndex.workspaceId,
			revisionId: workspaceOutputIndex.revisionId,
			skillRunId: workspaceOutputIndex.skillRunId,
		})
		.from(workspaceOutputIndex)
		.where(
			and(
				isNull(workspaceOutputIndex.accessEnvelope),
				isNotNull(workspaceOutputIndex.skillRunId),
			),
		)
		.orderBy(asc(workspaceOutputIndex.id))
		.limit(limit);
}

/** Fills a still-null envelope only; a stored one is never replaced. */
export async function fillWorkspaceOutputIndexEnvelope(
	db: DbQueryClient,
	params: {
		organizationId: string;
		revisionId: string;
		accessEnvelope: string;
	},
): Promise<void> {
	await db
		.update(workspaceOutputIndex)
		.set({ accessEnvelope: params.accessEnvelope })
		.where(
			and(
				eq(workspaceOutputIndex.organizationId, params.organizationId),
				eq(workspaceOutputIndex.revisionId, params.revisionId),
				isNull(workspaceOutputIndex.accessEnvelope),
			),
		);
}
