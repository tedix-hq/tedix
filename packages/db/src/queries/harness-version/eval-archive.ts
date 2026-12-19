import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type HarnessEvalResultRow,
	harnessEvalResults,
} from "../../schema/harness-evaluations";

type EvalResultArchiveScope = {
	organizationId: string;
	tediId: string;
	resultId: string;
};

function evalResultArchiveScope(
	table: typeof harnessEvalResults,
	scope: EvalResultArchiveScope,
) {
	return and(
		eq(table.id, scope.resultId),
		eq(table.tediId, scope.tediId),
		eq(table.orgId, scope.organizationId),
	);
}

// Use the database's own text representation for the compare-and-set. SQLite
// stores JSON as text, while core Postgres stores it as jsonb.
function archiveGatesText(table: typeof harnessEvalResults) {
	return sql<string | null>`cast(${table.gates} as text)`;
}

function archiveMetadataText(table: typeof harnessEvalResults) {
	return sql<string | null>`cast(${table.metadata} as text)`;
}

export async function getEvalResultForArchive(
	db: DbQueryClient,
	scope: EvalResultArchiveScope,
) {
	const table = coreTable(db, harnessEvalResults);
	return (
		await db
			.select({
				harnessVersionId: table.harnessVersionId,
				gates: archiveGatesText(table).as("archive_gates_text"),
				metadata: archiveMetadataText(table).as("archive_metadata_text"),
			})
			.from(table)
			.where(evalResultArchiveScope(table, scope))
			.limit(1)
	)[0];
}

export async function publishEvalResultArchive(
	db: DbQueryClient,
	scope: EvalResultArchiveScope,
	snapshot: NonNullable<Awaited<ReturnType<typeof getEvalResultForArchive>>>,
	pointer: Pick<HarnessEvalResultRow, "archiveBodySha256" | "archiveBodyBytes">,
) {
	const table = coreTable(db, harnessEvalResults);
	const matches = await db
		.update(table)
		.set(pointer)
		.where(
			and(
				evalResultArchiveScope(table, scope),
				eq(table.harnessVersionId, snapshot.harnessVersionId),
				sql`${archiveGatesText(table)} is not distinct from ${snapshot.gates}`,
				sql`${archiveMetadataText(table)} is not distinct from ${snapshot.metadata}`,
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
}
