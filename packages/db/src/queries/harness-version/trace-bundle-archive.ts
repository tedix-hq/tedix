import {
	and,
	asc,
	eq,
	gt,
	isNotNull,
	isNull,
	ne,
	type SQL,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type HarnessSubjectTraceBundleRow,
	harnessSubjectTraceBundles,
	type TraceBundleRow,
	traceBundles,
} from "../../schema/harness-trace-bundles";

type TraceBundleArchiveScope = {
	organizationId: string;
	tediId: string;
	bundleId: string;
};

function traceBundleArchiveScope(
	table: typeof traceBundles,
	scope: TraceBundleArchiveScope,
) {
	return and(
		eq(table.id, scope.bundleId),
		eq(table.tediId, scope.tediId),
		eq(table.orgId, scope.organizationId),
	);
}

// Use the database's own text representation for the compare-and-set. SQLite
// stores JSON as text, while core Postgres stores it as jsonb.
function archiveMetadataText(table: typeof traceBundles) {
	return sql<string | null>`cast(${table.metadata} as text)`;
}

export async function getTraceBundleForArchive(
	db: DbQueryClient,
	scope: TraceBundleArchiveScope,
) {
	const table = coreTable(db, traceBundles);
	return (
		await db
			.select({
				summary: table.summary,
				metadata: archiveMetadataText(table).as("archive_metadata_text"),
				outcome: table.outcome,
			})
			.from(table)
			.where(traceBundleArchiveScope(table, scope))
			.limit(1)
	)[0];
}

export async function publishTraceBundleArchive(
	db: DbQueryClient,
	scope: TraceBundleArchiveScope,
	snapshot: NonNullable<Awaited<ReturnType<typeof getTraceBundleForArchive>>>,
	pointer: Pick<TraceBundleRow, "archiveBodySha256" | "archiveBodyBytes">,
) {
	const table = coreTable(db, traceBundles);
	const matches = await db
		.update(table)
		.set(pointer)
		.where(
			and(
				traceBundleArchiveScope(table, scope),
				sql`${table.summary} is not distinct from ${snapshot.summary}`,
				sql`${archiveMetadataText(table)} is not distinct from ${snapshot.metadata}`,
				sql`${table.outcome} is not distinct from ${snapshot.outcome}`,
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
}

export type TraceBundleBodyPageFilter =
	| "terminal_unindexed"
	| "indexed"
	| "all";

export interface ListOrganizationTraceBundleBodiesParams {
	organizationId: string;
	filter: TraceBundleBodyPageFilter;
	afterId?: string;
	limit: number;
}

/** One organization's bundle bodies in id order, for an operator's paced move. */
export async function listOrganizationTraceBundleBodies(
	db: DbQueryClient,
	params: ListOrganizationTraceBundleBodiesParams,
) {
	const table = coreTable(db, traceBundles);
	const conditions: SQL[] = [eq(table.orgId, params.organizationId)];
	if (params.afterId !== undefined)
		conditions.push(gt(table.id, params.afterId));
	if (params.filter === "terminal_unindexed") {
		conditions.push(
			isNull(table.archiveBodySha256),
			isNotNull(table.outcome),
			ne(table.outcome, "unknown"),
		);
	} else if (params.filter === "indexed") {
		conditions.push(isNotNull(table.archiveBodySha256));
	}
	return db
		.select({
			id: table.id,
			tediId: table.tediId,
			summary: table.summary,
			metadata: archiveMetadataText(table).as("archive_metadata_text"),
			outcome: table.outcome,
			archiveBodySha256: table.archiveBodySha256,
			archiveBodyBytes: table.archiveBodyBytes,
		})
		.from(table)
		.where(and(...conditions))
		.orderBy(asc(table.id))
		.limit(params.limit);
}

/** Drop the R2 index of one bundle so reads use the core columns again. */
export async function clearTraceBundleArchive(
	db: DbQueryClient,
	scope: TraceBundleArchiveScope,
	archiveBodySha256: string,
) {
	const table = coreTable(db, traceBundles);
	const matches = await db
		.update(table)
		.set({ archiveBodySha256: null, archiveBodyBytes: null })
		.where(
			and(
				traceBundleArchiveScope(table, scope),
				eq(table.archiveBodySha256, archiveBodySha256),
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
}

export type HarnessSubjectTraceBundleArchiveScope = {
	organizationId: string;
	bundleId: string;
};

function harnessSubjectTraceBundleArchiveScope(
	table: typeof harnessSubjectTraceBundles,
	scope: HarnessSubjectTraceBundleArchiveScope,
) {
	return and(
		eq(table.id, scope.bundleId),
		eq(table.orgId, scope.organizationId),
	);
}

function subjectArchiveMetadataText(table: typeof harnessSubjectTraceBundles) {
	return sql<string | null>`cast(${table.metadata} as text)`;
}

export async function getHarnessSubjectTraceBundleForArchive(
	db: DbQueryClient,
	scope: HarnessSubjectTraceBundleArchiveScope,
) {
	const table = coreTable(db, harnessSubjectTraceBundles);
	return (
		await db
			.select({
				subjectKind: table.subjectKind,
				subjectId: table.subjectId,
				conversationId: table.conversationId,
				summary: table.summary,
				metadata: subjectArchiveMetadataText(table).as("archive_metadata_text"),
				outcome: table.outcome,
			})
			.from(table)
			.where(harnessSubjectTraceBundleArchiveScope(table, scope))
			.limit(1)
	)[0];
}

/** Index a verified R2 copy, only if the body is still the one copied. */
export async function publishHarnessSubjectTraceBundleArchive(
	db: DbQueryClient,
	scope: HarnessSubjectTraceBundleArchiveScope,
	snapshot: NonNullable<
		Awaited<ReturnType<typeof getHarnessSubjectTraceBundleForArchive>>
	>,
	pointer: Pick<
		HarnessSubjectTraceBundleRow,
		"archiveBodySha256" | "archiveBodyBytes"
	>,
) {
	const table = coreTable(db, harnessSubjectTraceBundles);
	const matches = await db
		.update(table)
		.set(pointer)
		.where(
			and(
				harnessSubjectTraceBundleArchiveScope(table, scope),
				sql`${table.summary} is not distinct from ${snapshot.summary}`,
				sql`${subjectArchiveMetadataText(table)} is not distinct from ${snapshot.metadata}`,
				sql`${table.outcome} is not distinct from ${snapshot.outcome}`,
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
}

/** One organization's subject bundle bodies in id order, for an operator's paced move. */
export async function listOrganizationHarnessSubjectTraceBundleBodies(
	db: DbQueryClient,
	params: ListOrganizationTraceBundleBodiesParams,
) {
	const table = coreTable(db, harnessSubjectTraceBundles);
	const conditions: SQL[] = [eq(table.orgId, params.organizationId)];
	if (params.afterId !== undefined)
		conditions.push(gt(table.id, params.afterId));
	if (params.filter === "terminal_unindexed") {
		conditions.push(
			isNull(table.archiveBodySha256),
			isNotNull(table.outcome),
			ne(table.outcome, "unknown"),
		);
	} else if (params.filter === "indexed") {
		conditions.push(isNotNull(table.archiveBodySha256));
	}
	return db
		.select({
			id: table.id,
			subjectKind: table.subjectKind,
			subjectId: table.subjectId,
			conversationId: table.conversationId,
			summary: table.summary,
			metadata: subjectArchiveMetadataText(table).as("archive_metadata_text"),
			outcome: table.outcome,
			archiveBodySha256: table.archiveBodySha256,
			archiveBodyBytes: table.archiveBodyBytes,
		})
		.from(table)
		.where(and(...conditions))
		.orderBy(asc(table.id))
		.limit(params.limit);
}

/** Drop the R2 index of one subject bundle so reads use the core columns again. */
export async function clearHarnessSubjectTraceBundleArchive(
	db: DbQueryClient,
	scope: HarnessSubjectTraceBundleArchiveScope,
	archiveBodySha256: string,
) {
	const table = coreTable(db, harnessSubjectTraceBundles);
	const matches = await db
		.update(table)
		.set({ archiveBodySha256: null, archiveBodyBytes: null })
		.where(
			and(
				harnessSubjectTraceBundleArchiveScope(table, scope),
				eq(table.archiveBodySha256, archiveBodySha256),
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
}
