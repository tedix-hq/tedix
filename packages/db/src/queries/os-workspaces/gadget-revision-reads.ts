import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { sqliteIndexHint } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type OsGadgetCodeRow,
	type OsGadgetRevisionRow,
	osGadgetCode as d1OsGadgetCode,
	osGadgetCodeBlobs as d1OsGadgetCodeBlobs,
	osGadgetRevisions as d1OsGadgetRevisions,
} from "../../schema/os-gadgets";
import type { OsGadgetScopeParams } from "./gadgets";

export async function getOsGadgetRevision(
	db: DbQueryClient,
	params: { organizationId: string; revisionId: string },
): Promise<OsGadgetRevisionRow | undefined> {
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const [row] = await db
		.select()
		.from(osGadgetRevisions)
		.where(
			and(
				eq(osGadgetRevisions.organizationId, params.organizationId),
				eq(osGadgetRevisions.id, params.revisionId),
			),
		)
		.limit(1);
	return row;
}

/** Several revisions of one organization in a single query, keyed by revision id. */
export async function listOsGadgetRevisionsByIds(
	db: DbQueryClient,
	params: { organizationId: string; revisionIds: string[] },
): Promise<Map<string, OsGadgetRevisionRow>> {
	if (params.revisionIds.length === 0) return new Map();
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const rows = await db
		.select()
		.from(osGadgetRevisions)
		.where(
			and(
				// Unary plus keeps SQLite on the primary key instead of the org index.
				sql`${sqliteIndexHint(db, osGadgetRevisions.organizationId)} = ${params.organizationId}`,
				// bound-params: callers pass at most one revision id per listed gadget (limit 50)
				inArray(osGadgetRevisions.id, params.revisionIds),
			),
		);
	return new Map(rows.map((row) => [row.id, row]));
}

/**
 * The source files recorded with one revision; undefined when it carries no
 * code. The files come from the shared blob the row points at.
 */
export async function getOsGadgetCode(
	db: DbQueryClient,
	params: { organizationId: string; revisionId: string },
): Promise<OsGadgetCodeRow | undefined> {
	const osGadgetCode = coreTable(db, d1OsGadgetCode);
	const osGadgetCodeBlobs = coreTable(db, d1OsGadgetCodeBlobs);
	const [row] = await db
		.select({
			revisionId: osGadgetCode.revisionId,
			organizationId: osGadgetCode.organizationId,
			gadgetId: osGadgetCode.gadgetId,
			codeLength: osGadgetCode.codeLength,
			createdAt: osGadgetCode.createdAt,
			filesSha256: osGadgetCode.filesSha256,
			blobFiles: sql<string | null>`${osGadgetCodeBlobs.files}`.as(
				"blob_files",
			),
		})
		.from(osGadgetCode)
		.leftJoin(
			osGadgetCodeBlobs,
			and(
				eq(osGadgetCodeBlobs.organizationId, osGadgetCode.organizationId),
				eq(osGadgetCodeBlobs.sha256, osGadgetCode.filesSha256),
			),
		)
		.where(
			and(
				eq(osGadgetCode.organizationId, params.organizationId),
				eq(osGadgetCode.revisionId, params.revisionId),
			),
		)
		.limit(1);
	if (!row) return undefined;
	const { blobFiles, ...code } = row;
	if (blobFiles === null)
		throw new Error(`Gadget code files are missing for ${code.revisionId}`);
	return { ...code, files: blobFiles };
}

/**
 * The hash of one revision's files without the files themselves, so a caller
 * that already holds that content skips the large read. Null for a row
 * written before the files were shared: it has no stored hash.
 */
export async function getOsGadgetCodeHash(
	db: DbQueryClient,
	params: { organizationId: string; revisionId: string },
): Promise<
	| {
			gadgetId: string;
			filesSha256: string | null;
			codeLength: number;
			createdAt: string;
	  }
	| undefined
> {
	const osGadgetCode = coreTable(db, d1OsGadgetCode);
	const [row] = await db
		.select({
			gadgetId: osGadgetCode.gadgetId,
			filesSha256: osGadgetCode.filesSha256,
			codeLength: osGadgetCode.codeLength,
			createdAt: osGadgetCode.createdAt,
		})
		.from(osGadgetCode)
		.where(
			and(
				eq(osGadgetCode.organizationId, params.organizationId),
				eq(osGadgetCode.revisionId, params.revisionId),
			),
		)
		.limit(1);
	return row;
}

export async function listOsGadgetRevisions(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
	options: { limit?: number } = {},
): Promise<OsGadgetRevisionRow[]> {
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	return db
		.select()
		.from(osGadgetRevisions)
		.where(
			and(
				eq(osGadgetRevisions.organizationId, params.organizationId),
				eq(osGadgetRevisions.gadgetId, params.gadgetId),
			),
		)
		.orderBy(desc(osGadgetRevisions.revision))
		.limit(Math.min(Math.max(options.limit ?? 50, 1), 200));
}
