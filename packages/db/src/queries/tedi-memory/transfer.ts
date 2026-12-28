import { and, asc, eq, exists, gt, inArray, notExists, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { TediMemoryDocumentRow } from "../../schema/tedi-memory";
import { batchNonEmpty, chunkForBoundParams } from "../../utils/batch";
import type { TediDocumentTable } from "./documents";
import { routeLock } from "./routes";
import {
	tediMemoryDocuments,
	tediMemoryStoreRoutes,
	tedis,
} from "../../schema-pg/tables/tedis";

/** The route while the restore holding `claim` copies rows back. */
function restoreHolds(
	db: DbQueryClient,
	organizationId: string,
	claim: string,
) {
	return db
		.select({ held: sql`1`.as("held") })
		.from(tediMemoryStoreRoutes)
		.where(
			and(
				eq(tediMemoryStoreRoutes.organizationId, organizationId),
				eq(tediMemoryStoreRoutes.plane, "restoring"),
				eq(tediMemoryStoreRoutes.updatedAt, claim),
			),
		);
}

/**
 * Delete the organization's shared rows for the restore holding `claim`.
 * False, with nothing deleted, once another move holds the route.
 */
export async function clearTediMemoryForRestore(
	db: DbQueryClient,
	params: { organizationId: string; claim: string },
): Promise<boolean> {
	const holds = restoreHolds(db, params.organizationId, params.claim);
	const results = await db.batch(
		batchNonEmpty([
			...routeLock(db, params.organizationId, "write"),
			restoreHolds(db, params.organizationId, params.claim),
			db
				.delete(tediMemoryDocuments)
				.where(
					and(
						eq(tediMemoryDocuments.organizationId, params.organizationId),
						exists(holds),
					),
				),
		]),
	);
	return (results.at(-2) as unknown[]).length === 1;
}

/**
 * Insert copied rows exactly as read, all or none, for the restore holding
 * `claim`. False, with nothing stored, once another move holds the route.
 */
export async function insertTediMemoryRowsForRestore(
	db: DbQueryClient,
	params: {
		organizationId: string;
		claim: string;
		rows: readonly TediMemoryDocumentRow[];
	},
): Promise<boolean> {
	if (params.rows.some((row) => row.organizationId !== params.organizationId))
		throw new Error("Tedi memory row is outside this organization");
	if (!params.rows.length) return true;
	const holds = restoreHolds(db, params.organizationId, params.claim);
	// Rows inserted after the route moved are removed again by exact id, in
	// bounded chunks.
	const undo = chunkForBoundParams(
		params.rows.map((row) => row.id),
		50,
	).map((ids) =>
		db
			.delete(tediMemoryDocuments)
			.where(and(inArray(tediMemoryDocuments.id, ids), notExists(holds)))
			.returning({ undoneId: tediMemoryDocuments.id }),
	);
	const results = await db.batch(
		batchNonEmpty([
			...routeLock(db, params.organizationId, "write"),
			...params.rows.map((row) => db.insert(tediMemoryDocuments).values(row)),
			...undo,
		]),
	);
	return results
		.slice(results.length - undo.length)
		.every((undone) => (undone as unknown[]).length === 0);
}

/** One page of an organization's documents in id order, for copying between stores. */
export async function listTediMemoryDocumentPage(
	db: DbQueryClient,
	params: { organizationId: string; afterId?: string; limit: number },
	table: TediDocumentTable = tediMemoryDocuments,
): Promise<TediMemoryDocumentRow[]> {
	return db
		.select()
		.from(table)
		.where(
			and(
				eq(table.organizationId, params.organizationId),
				params.afterId === undefined ? undefined : gt(table.id, params.afterId),
			),
		)
		.orderBy(asc(table.id))
		.limit(params.limit);
}

/** Only for a store that is not serving the organization. */
export async function deleteTediMemoryDocumentsForOrganization(
	db: DbQueryClient,
	organizationId: string,
	table: TediDocumentTable = tediMemoryDocuments,
): Promise<number> {
	const deleted = await db
		.delete(table)
		.where(eq(table.organizationId, organizationId))
		.returning({ id: table.id });
	return deleted.length;
}

/** Insert copied rows exactly as read, all or none. */
export async function insertTediMemoryDocumentRows(
	db: DbQueryClient,
	rows: readonly TediMemoryDocumentRow[],
	table: TediDocumentTable = tediMemoryDocuments,
): Promise<number> {
	const [first, ...rest] = rows;
	if (!first) return 0;
	// One statement per row keeps each one small.
	await db.batch([
		db.insert(table).values(first),
		...rest.map((row) => db.insert(table).values(row)),
	]);
	return rows.length;
}

/** The given tedis that still exist in the organization. */
export async function listExistingTediIds(
	db: DbQueryClient,
	params: { organizationId: string; tediIds: readonly string[] },
): Promise<string[]> {
	const found: string[] = [];
	for (let start = 0; start < params.tediIds.length; start += 50) {
		const rows = await db
			.select({ id: tedis.id })
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, params.organizationId),
					inArray(tedis.id, params.tediIds.slice(start, start + 50)),
				),
			);
		found.push(...rows.map((row) => row.id));
	}
	return found;
}
