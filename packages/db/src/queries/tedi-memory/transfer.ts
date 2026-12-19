import { and, asc, eq, exists, gt, inArray, notExists, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type TediMemoryDocumentRow,
	tediMemoryDocuments as schemaTediMemoryDocuments,
	tediMemoryStoreRoutes as schemaTediMemoryStoreRoutes,
} from "../../schema/tedi-memory";
import { tedis as schemaTedis } from "../../schema/tedis";
import { batchNonEmpty, chunkForBoundParams } from "../../utils/batch";
import { routeLock } from "./routes";

/** The route while the restore holding `claim` copies rows back. */
function restoreHolds(
	db: DbQueryClient,
	organizationId: string,
	claim: string,
) {
	const routes = coreTable(db, schemaTediMemoryStoreRoutes);
	return db
		.select({ held: sql`1`.as("held") })
		.from(routes)
		.where(
			and(
				eq(routes.organizationId, organizationId),
				eq(routes.plane, "restoring"),
				eq(routes.updatedAt, claim),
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
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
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
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	const holds = restoreHolds(db, params.organizationId, params.claim);
	// Rows inserted after the route moved are removed again by exact id, in
	// chunks that stay under D1's bound-parameter limit.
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
): Promise<TediMemoryDocumentRow[]> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	return db
		.select()
		.from(tediMemoryDocuments)
		.where(
			and(
				eq(tediMemoryDocuments.organizationId, params.organizationId),
				params.afterId === undefined
					? undefined
					: gt(tediMemoryDocuments.id, params.afterId),
			),
		)
		.orderBy(asc(tediMemoryDocuments.id))
		.limit(params.limit);
}

/** Only for a store that is not serving the organization. */
export async function deleteTediMemoryDocumentsForOrganization(
	db: DbQueryClient,
	organizationId: string,
): Promise<number> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	const deleted = await db
		.delete(tediMemoryDocuments)
		.where(eq(tediMemoryDocuments.organizationId, organizationId))
		.returning({ id: tediMemoryDocuments.id });
	return deleted.length;
}

/** Insert copied rows exactly as read, all or none. */
export async function insertTediMemoryDocumentRows(
	db: DbQueryClient,
	rows: readonly TediMemoryDocumentRow[],
): Promise<number> {
	const [first, ...rest] = rows;
	if (!first) return 0;
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	// One statement per row stays under D1's bound-parameter limit.
	await db.batch([
		db.insert(tediMemoryDocuments).values(first),
		...rest.map((row) => db.insert(tediMemoryDocuments).values(row)),
	]);
	return rows.length;
}

/** The given tedis that still exist in the organization. */
export async function listExistingTediIds(
	db: DbQueryClient,
	params: { organizationId: string; tediIds: readonly string[] },
): Promise<string[]> {
	const tedis = coreTable(db, schemaTedis);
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
