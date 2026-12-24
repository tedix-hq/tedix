import type { TediDocumentTable } from "./documents";
import { tediMemoryDocuments as sharedDocuments } from "../../schema-pg/core";
import { and, asc, desc, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	type TediMemoryDocumentKind,
	type TediMemoryDocumentRow,
} from "../../schema/tedi-memory";
import { documentScope, type TediMemoryDocumentParams } from "./documents";

export async function getTediMemoryDocumentVersion(
	db: DbQueryClient,
	params: TediMemoryDocumentParams & { version: number },
	table: TediDocumentTable = sharedDocuments,
): Promise<TediMemoryDocumentRow | null> {
	const [row] = await db
		.select()
		.from(table)
		.where(
			and(documentScope(db, params, table), eq(table.version, params.version)),
		)
		.limit(1);
	return row ?? null;
}

/** Versions of one document, newest first. */
export async function listTediMemoryDocumentVersions(
	db: DbQueryClient,
	params: TediMemoryDocumentParams & { limit: number },
	table: TediDocumentTable = sharedDocuments,
): Promise<TediMemoryDocumentRow[]> {
	return db
		.select()
		.from(table)
		.where(documentScope(db, params, table))
		.orderBy(desc(table.version))
		.limit(params.limit);
}

/** Versions of one document, oldest first. */
export async function listTediMemoryDocumentHistory(
	db: DbQueryClient,
	params: TediMemoryDocumentParams,
	table: TediDocumentTable = sharedDocuments,
): Promise<TediMemoryDocumentRow[]> {
	return db
		.select()
		.from(table)
		.where(documentScope(db, params, table))
		.orderBy(asc(table.version));
}

/** Every document a tedi has written, by name. */
export async function listTediMemoryDocumentKeys(
	db: DbQueryClient,
	params: { organizationId: string; tediId: string },
	table: TediDocumentTable = sharedDocuments,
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
