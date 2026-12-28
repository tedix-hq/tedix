import { and, asc, desc, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type {
	TediMemoryDocumentKind,
	TediMemoryDocumentRow,
} from "../../schema/tedi-memory";
import {
	documentScope,
	type TediDocumentTable,
	type TediMemoryDocumentParams,
} from "./documents";
import { tediMemoryDocuments } from "../../schema-pg/tables/tedis";

export async function getTediMemoryDocumentVersion(
	db: DbQueryClient,
	params: TediMemoryDocumentParams & { version: number },
	table: TediDocumentTable = tediMemoryDocuments,
): Promise<TediMemoryDocumentRow | null> {
	const [row] = await db
		.select()
		.from(table)
		.where(and(documentScope(params, table), eq(table.version, params.version)))
		.limit(1);
	return row ?? null;
}

/** Versions of one document, newest first. */
export async function listTediMemoryDocumentVersions(
	db: DbQueryClient,
	params: TediMemoryDocumentParams & { limit: number },
	table: TediDocumentTable = tediMemoryDocuments,
): Promise<TediMemoryDocumentRow[]> {
	return db
		.select()
		.from(table)
		.where(documentScope(params, table))
		.orderBy(desc(table.version))
		.limit(params.limit);
}

/** Versions of one document, oldest first. */
export async function listTediMemoryDocumentHistory(
	db: DbQueryClient,
	params: TediMemoryDocumentParams,
	table: TediDocumentTable = tediMemoryDocuments,
): Promise<TediMemoryDocumentRow[]> {
	return db
		.select()
		.from(table)
		.where(documentScope(params, table))
		.orderBy(asc(table.version));
}

/** Every document a tedi has written, by name. */
export async function listTediMemoryDocumentKeys(
	db: DbQueryClient,
	params: { organizationId: string; tediId: string },
	table: TediDocumentTable = tediMemoryDocuments,
): Promise<{ kind: TediMemoryDocumentKind; name: string }[]> {
	return db
		.selectDistinct({
			kind: table.kind,
			name: table.name,
		})
		.from(table)
		.where(
			and(
				eq(table.organizationId, params.organizationId),
				eq(table.tediId, params.tediId),
			),
		)
		.orderBy(asc(table.name), asc(table.kind));
}
