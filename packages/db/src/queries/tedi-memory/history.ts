import { and, asc, desc, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type TediMemoryDocumentKind,
	type TediMemoryDocumentRow,
	tediMemoryDocuments as schemaTediMemoryDocuments,
} from "../../schema/tedi-memory";
import { documentScope, type TediMemoryDocumentParams } from "./documents";

export async function getTediMemoryDocumentVersion(
	db: DbQueryClient,
	params: TediMemoryDocumentParams & { version: number },
): Promise<TediMemoryDocumentRow | null> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	const [row] = await db
		.select()
		.from(tediMemoryDocuments)
		.where(
			and(
				documentScope(db, params),
				eq(tediMemoryDocuments.version, params.version),
			),
		)
		.limit(1);
	return row ?? null;
}

/** Versions of one document, newest first. */
export async function listTediMemoryDocumentVersions(
	db: DbQueryClient,
	params: TediMemoryDocumentParams & { limit: number },
): Promise<TediMemoryDocumentRow[]> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	return db
		.select()
		.from(tediMemoryDocuments)
		.where(documentScope(db, params))
		.orderBy(desc(tediMemoryDocuments.version))
		.limit(params.limit);
}

/** Versions of one document, oldest first. */
export async function listTediMemoryDocumentHistory(
	db: DbQueryClient,
	params: TediMemoryDocumentParams,
): Promise<TediMemoryDocumentRow[]> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	return db
		.select()
		.from(tediMemoryDocuments)
		.where(documentScope(db, params))
		.orderBy(asc(tediMemoryDocuments.version));
}

/** Every document a tedi has written, by name. */
export async function listTediMemoryDocumentKeys(
	db: DbQueryClient,
	params: { organizationId: string; tediId: string },
): Promise<{ kind: TediMemoryDocumentKind; name: string }[]> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	return db
		.selectDistinct({
			kind: tediMemoryDocuments.kind,
			name: tediMemoryDocuments.name,
		})
		.from(tediMemoryDocuments)
		.where(
			and(
				eq(tediMemoryDocuments.organizationId, params.organizationId),
				eq(tediMemoryDocuments.tediId, params.tediId),
			),
		)
		.orderBy(asc(tediMemoryDocuments.name), asc(tediMemoryDocuments.kind));
}
