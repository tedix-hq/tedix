import { and, asc, eq, gt, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	osGadgetCode as d1OsGadgetCode,
	osGadgetCodeBlobs as d1OsGadgetCodeBlobs,
	osGadgetRevisions as d1OsGadgetRevisions,
} from "../../schema/os-workspaces";

/**
 * Runtime app source files are stored once per organization and content in
 * `os_gadget_code_blobs`. `os_gadget_code` keeps one small row per revision
 * that points at them. The same editor installed on a thousand outputs is one
 * copy of its files, not a thousand.
 */

export interface OsGadgetCodeFiles {
	/** JSON object: file name -> source text. */
	files: string;
	codeLength: number;
}

/** Hex SHA-256 of the files text as UTF-8; the blob's key. */
export async function osGadgetCodeSha256(files: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(files),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export interface OsGadgetCodeBlobParams extends OsGadgetCodeFiles {
	organizationId: string;
	sha256: string;
	createdAt: string;
}

/** Store the files unless this organization already has the same content. */
export function buildEnsureOsGadgetCodeBlobStatement(
	db: DbQueryClient,
	params: OsGadgetCodeBlobParams,
) {
	const osGadgetCodeBlobs = coreTable(db, d1OsGadgetCodeBlobs);
	return db
		.insert(osGadgetCodeBlobs)
		.values({
			organizationId: params.organizationId,
			sha256: params.sha256,
			files: params.files,
			codeLength: params.codeLength,
			createdAt: params.createdAt,
		})
		.onConflictDoNothing();
}

/**
 * The two statements that record a revision's code inside a batch which also
 * writes that revision: the blob (skipped when the content exists) and the
 * pointer row. For a D1 CAS chain, write the pointer first with the preceding
 * write's changes() fence, then fence the blob on that pointer insert.
 */
export function buildOsGadgetRevisionCodeStatements(
	db: DbQueryClient,
	params: OsGadgetCodeFiles & {
		revisionId: string;
		sha256: string;
		createdAt: string;
		/** The preceding D1 statement must have changed one row. */
		guardD1PreviousWrite?: boolean;
	},
) {
	const osGadgetCode = coreTable(db, d1OsGadgetCode);
	const osGadgetCodeBlobs = coreTable(db, d1OsGadgetCodeBlobs);
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const fromRevision = and(
		eq(osGadgetRevisions.id, params.revisionId),
		params.guardD1PreviousWrite ? sql`changes() = 1` : undefined,
	);
	const statements = [
		db
			.insert(osGadgetCodeBlobs)
			.select(
				db
					.select({
						organizationId: osGadgetRevisions.organizationId,
						sha256: sql<string>`${params.sha256}`.as("sha256"),
						files: sql<string>`${params.files}`.as("files"),
						codeLength: sql<number>`${params.codeLength}`.as("code_length"),
						createdAt: sql<string>`${params.createdAt}`.as("created_at"),
					})
					.from(osGadgetRevisions)
					.where(fromRevision),
			)
			.onConflictDoNothing(),
		db.insert(osGadgetCode).select(
			db
				.select({
					revisionId: osGadgetRevisions.id,
					organizationId: osGadgetRevisions.organizationId,
					gadgetId: osGadgetRevisions.gadgetId,
					files: sql<string>`''`.as("files"),
					codeLength: sql<number>`${params.codeLength}`.as("code_length"),
					createdAt: sql<string>`${params.createdAt}`.as("created_at"),
					filesSha256: sql<string>`${params.sha256}`.as("files_sha256"),
				})
				.from(osGadgetRevisions)
				.where(fromRevision),
		),
	] as const;
	return params.guardD1PreviousWrite
		? ([statements[1], statements[0]] as const)
		: statements;
}

/** One organization's code blobs in hash order, for an operator's paced move to R2. */
export async function listOrganizationOsGadgetCodeBlobs(
	db: DbQueryClient,
	params: { organizationId: string; afterSha256?: string; limit: number },
) {
	const osGadgetCodeBlobs = coreTable(db, d1OsGadgetCodeBlobs);
	return db
		.select({
			sha256: osGadgetCodeBlobs.sha256,
			files: osGadgetCodeBlobs.files,
			codeLength: osGadgetCodeBlobs.codeLength,
		})
		.from(osGadgetCodeBlobs)
		.where(
			and(
				eq(osGadgetCodeBlobs.organizationId, params.organizationId),
				params.afterSha256 === undefined
					? undefined
					: gt(osGadgetCodeBlobs.sha256, params.afterSha256),
			),
		)
		.orderBy(asc(osGadgetCodeBlobs.sha256))
		.limit(params.limit);
}

/**
 * Turn a code row that carries its files into the blob and the pointer row
 * that replace it. Callers keep building rows with `files`; the writers in
 * this package call this before their batch.
 */
export async function splitOsGadgetCodeRow(
	row: typeof d1OsGadgetCode.$inferInsert,
): Promise<{
	blob: OsGadgetCodeBlobParams;
	code: typeof d1OsGadgetCode.$inferInsert;
}> {
	const sha256 = await osGadgetCodeSha256(row.files);
	return {
		blob: {
			organizationId: row.organizationId,
			sha256,
			files: row.files,
			codeLength: row.codeLength,
			createdAt: row.createdAt ?? new Date().toISOString(),
		},
		code: { ...row, files: "", filesSha256: sha256 },
	};
}
