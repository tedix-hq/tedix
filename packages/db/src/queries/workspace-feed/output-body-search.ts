import { and, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workspaceOutputIndex as index } from "../../schema-pg/tables/workspaces";

export async function indexCurrentOutputBody(
	db: DbQueryClient,
	revision: { organizationId: string; outputId: string; id: string },
	text: string,
) {
	await db
		.update(index)
		.set({ bodySearchText: text })
		.where(
			and(
				eq(index.organizationId, revision.organizationId),
				eq(index.outputId, revision.outputId),
				eq(index.revisionId, revision.id),
				eq(index.isCurrent, 1),
				isNull(index.bodySearchText),
			),
		);
}

/** A bounded page of the saved revisions not yet projected into body search. */
export async function listUnindexedOutputBodies(
	db: DbQueryClient,
	after: number,
	limit: number,
) {
	return db
		.select({
			sequence: index.sequence,
			id: index.revisionId,
			organizationId: index.organizationId,
			outputId: index.outputId,
			bodyR2Key: index.bodyR2Key,
			contentSha256: index.contentSha256,
			contentBytes: index.contentBytes,
		})
		.from(index)
		.where(
			and(
				eq(index.isCurrent, 1),
				isNull(index.bodySearchText),
				isNotNull(index.bodyR2Key),
				inArray(index.outputKind, ["document", "presentation"]),
				gt(index.sequence, after),
			),
		)
		.orderBy(index.sequence)
		.limit(limit);
}
