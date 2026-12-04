import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	graphRetrievalEvidenceArchives,
	graphRetrievalGraduationEvaluations,
} from "../schema/graph-retrieval-benchmarks";

type Archive = typeof graphRetrievalEvidenceArchives.$inferSelect;
export type GraphRetrievalArchiveScope = Pick<
	Archive,
	"organizationId" | "policy" | "sourceId"
>;

export async function getGraphRetrievalEvidenceArchive(
	db: DbClient,
	scope: GraphRetrievalArchiveScope,
) {
	const table = coreTable(db, graphRetrievalEvidenceArchives);
	const [archive] = await db
		.select()
		.from(table)
		.where(
			and(
				eq(table.organizationId, scope.organizationId),
				eq(table.policy, scope.policy),
				eq(table.sourceId, scope.sourceId),
			),
		);
	return archive ?? null;
}

export async function publishGraphRetrievalEvidenceArchive(
	db: DbClient,
	archive: Archive,
) {
	const table = coreTable(db, graphRetrievalEvidenceArchives);
	await db.insert(table).values(archive).onConflictDoNothing();
	const published = await getGraphRetrievalEvidenceArchive(db, archive);
	return (
		published?.sha256 === archive.sha256 && published.bytes === archive.bytes
	);
}

export async function getGraphRetrievalGraduationEvaluation(
	db: DbClient,
	scope: { organizationId: string; evaluationId: string },
) {
	const table = coreTable(db, graphRetrievalGraduationEvaluations);
	const [evaluation] = await db
		.select()
		.from(table)
		.where(
			and(
				eq(table.organizationId, scope.organizationId),
				eq(table.id, scope.evaluationId),
			),
		);
	return evaluation ?? null;
}
