/** A tedi's own memory: one core document and named notes, kept as versions. */
import type { MemoryRevision } from "@tedix/agent-governance/types";
import {
	and,
	desc,
	eq,
	exists,
	inArray,
	isNull,
	lte,
	notExists,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type NewTediMemoryDocumentRow,
	type TediMemoryAuthorType,
	type TediMemoryDocumentKind,
	type TediMemoryDocumentRow,
	tediMemoryDocuments as schemaTediMemoryDocuments,
} from "../../schema/tedi-memory";
import { batchNonEmpty, chunkForBoundParams } from "../../utils/batch";
import {
	getTediMemoryStoreRoute,
	movedOffShared,
	routeLock,
	TEDI_MEMORY_MOVING_MESSAGE,
} from "./routes";

/** The name the core document is stored under. */
export const TEDI_CORE_MEMORY_NAME = "core";

export interface TediMemoryDocumentParams {
	organizationId: string;
	tediId: string;
	kind: TediMemoryDocumentKind;
	name: string;
}

export function documentScope(
	db: DbQueryClient,
	params: TediMemoryDocumentParams,
) {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	return and(
		eq(tediMemoryDocuments.organizationId, params.organizationId),
		eq(tediMemoryDocuments.tediId, params.tediId),
		eq(tediMemoryDocuments.kind, params.kind),
		eq(tediMemoryDocuments.name, params.name),
	);
}

function oldestDocumentVersion(
	db: DbQueryClient,
	params: TediMemoryDocumentParams,
) {
	const table = coreTable(db, schemaTediMemoryDocuments);
	return db
		.select({ oldestVersion: sql`min(${table.version})`.as("oldest_version") })
		.from(table)
		.where(documentScope(db, params));
}

/** Serialize Postgres bundle creation with writes that could create the same document. */
function documentCreationLock(
	db: DbQueryClient,
	scope: { organizationId: string; tediId: string },
) {
	if (coreStore(db) !== "postgres") return [];
	const key = `tedi-memory-create:${scope.organizationId}:${scope.tediId}`;
	return [
		db
			.select({
				creationLock:
					sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))`.as(
						"creation_lock",
					),
			})
			.from(sql`(select 1) as creation_lock_scope`),
	];
}

/** The newest version of one document, or null when it was never written. */
export async function getCurrentTediMemoryDocument(
	db: DbQueryClient,
	params: TediMemoryDocumentParams,
): Promise<TediMemoryDocumentRow | null> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	const [row] = await db
		.select()
		.from(tediMemoryDocuments)
		.where(documentScope(db, params))
		.orderBy(desc(tediMemoryDocuments.version))
		.limit(1);
	return row ?? null;
}

export interface TediMemoryNoteSummary {
	name: string;
	description: string;
	version: number;
	charCount: number;
	updatedAt: string;
}

/** The tedi's notes as they are now, without their text, by name. */
export async function listCurrentTediMemoryNotes(
	db: DbQueryClient,
	params: { organizationId: string; tediId: string },
): Promise<TediMemoryNoteSummary[]> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	const rows = await db
		.select({
			name: tediMemoryDocuments.name,
			description: tediMemoryDocuments.description,
			version: tediMemoryDocuments.version,
			charCount: tediMemoryDocuments.charCount,
			updatedAt: tediMemoryDocuments.createdAt,
			removed: tediMemoryDocuments.removed,
		})
		.from(tediMemoryDocuments)
		.where(
			and(
				eq(tediMemoryDocuments.organizationId, params.organizationId),
				eq(tediMemoryDocuments.tediId, params.tediId),
				eq(tediMemoryDocuments.kind, "note"),
				sql`${tediMemoryDocuments.version} = (
					SELECT MAX(newer.version) FROM tedi_memory_documents AS newer
					WHERE newer.organization_id = ${tediMemoryDocuments.organizationId}
						AND newer.tedi_id = ${tediMemoryDocuments.tediId}
						AND newer.kind = 'note'
						AND newer.name = ${tediMemoryDocuments.name}
				)`,
			),
		)
		.orderBy(tediMemoryDocuments.name);
	return rows
		.filter((row) => !row.removed)
		.map((row) => ({
			name: row.name,
			description: row.description ?? "",
			version: row.version,
			charCount: row.charCount,
			updatedAt: row.updatedAt,
		}));
}

export interface AppendTediMemoryVersionParams extends TediMemoryDocumentParams {
	id: string;
	revision?: TediMemoryDocumentRow["revision"];
	/** The version this change was made from; 0 for a document's first version. */
	baseVersion: number;
	sections?: Record<string, string> | null;
	description?: string | null;
	content?: string | null;
	removed?: boolean;
	charCount: number;
	authorType: TediMemoryAuthorType;
	authorId: string;
	changeSummary: string;
	createdAt: string;
	/** How many versions of this document to keep. */
	keepVersions: number;
}

/**
 * Adds the next version. Returns false when another change was stored from
 * the same base version first; the caller reads again and retries. Versions
 * older than `keepVersions` are dropped in the same batch. With `fenced`, a
 * shared write made after the organization moved is undone in the same batch.
 */
export async function appendTediMemoryDocumentVersion(
	db: DbQueryClient,
	params: AppendTediMemoryVersionParams,
	options: { fenced: boolean } = { fenced: false },
): Promise<boolean> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	const version = params.baseVersion + 1;
	const fence = movedOffShared(db, params.organizationId);
	const statements = [
		...(options.fenced ? routeLock(db, params.organizationId, "write") : []),
		...(params.baseVersion === 0 ? documentCreationLock(db, params) : []),
		db
			.insert(tediMemoryDocuments)
			.values({
				id: params.id,
				organizationId: params.organizationId,
				tediId: params.tediId,
				kind: params.kind,
				name: params.name,
				version:
					params.baseVersion === 0
						? sql`COALESCE((${oldestDocumentVersion(db, params)}), ${version})`
						: version,
				revision: params.revision ?? null,
				sections: params.sections ?? null,
				description: params.description ?? null,
				content: params.content ?? null,
				removed: params.removed ?? false,
				charCount: params.charCount,
				authorType: params.authorType,
				authorId: params.authorId,
				changeSummary: params.changeSummary,
				createdAt: params.createdAt,
			})
			.onConflictDoNothing()
			.returning({ storedId: tediMemoryDocuments.id }),
		db
			.delete(tediMemoryDocuments)
			.where(
				and(
					eq(tediMemoryDocuments.id, params.id),
					eq(tediMemoryDocuments.createdAt, params.createdAt),
					options.fenced ? exists(fence) : sql`0 = 1`,
				),
			)
			.returning({ undoneId: tediMemoryDocuments.id }),
		db
			.delete(tediMemoryDocuments)
			.where(
				and(
					documentScope(db, params),
					lte(tediMemoryDocuments.version, version - params.keepVersions),
					options.fenced ? notExists(fence) : undefined,
				),
			),
	];
	const results = await db.batch(batchNonEmpty(statements));
	const [inserted, undone] = results.slice(-3) as [
		{ storedId: string }[],
		{ undoneId: string }[],
	];
	if (undone.length > 0) throw new Error(TEDI_MEMORY_MOVING_MESSAGE);
	return inserted.length === 1;
}

export type TediMemoryBundleRow = Omit<
	NewTediMemoryDocumentRow,
	"organizationId" | "tediId"
>;

/** Insert whole histories into absent documents, including retained histories starting above version 1. */
export async function insertTediMemoryBundle(
	db: DbQueryClient,
	scope: { organizationId: string; tediId: string },
	rows: TediMemoryBundleRow[],
	options: { fenced: boolean },
): Promise<void> {
	if (!rows.length) return;
	const table = coreTable(db, schemaTediMemoryDocuments);
	const seen = new Set<string>();
	const inserts = rows.map((row) => {
		const document = `${row.kind}:${row.name}`;
		const version = seen.has(document)
			? row.version
			: sql`COALESCE((${oldestDocumentVersion(db, { ...row, ...scope })}), ${row.version})`;
		seen.add(document);
		return db.insert(table).values({ ...row, ...scope, version });
	});
	const undo = options.fenced
		? chunkForBoundParams(
				rows.map((row) => row.id),
				50,
			).map((ids) =>
				db
					.delete(table)
					.where(
						and(
							inArray(table.id, ids),
							exists(movedOffShared(db, scope.organizationId)),
						),
					)
					.returning({ undoneId: table.id }),
			)
		: [];
	const results = await db.batch(
		batchNonEmpty([
			...(options.fenced ? routeLock(db, scope.organizationId, "write") : []),
			...documentCreationLock(db, scope),
			...inserts,
			...undo,
		]),
	);
	if (
		undo.length &&
		results.slice(-undo.length).some((removed) => (removed as unknown[]).length)
	)
		throw new Error(TEDI_MEMORY_MOVING_MESSAGE);
}

export interface TediMemoryRevisionParams {
	organizationId: string;
	tediId: string;
	revisionId: string;
	/** Limits the lookup to one document when the caller names it. */
	document?: { kind: TediMemoryDocumentKind; name: string };
}

function revisionScope(db: DbQueryClient, params: TediMemoryRevisionParams) {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	return and(
		params.document
			? documentScope(db, { ...params, ...params.document })
			: and(
					eq(tediMemoryDocuments.organizationId, params.organizationId),
					eq(tediMemoryDocuments.tediId, params.tediId),
				),
		eq(tediMemoryDocuments.id, params.revisionId),
	);
}

export async function getTediMemoryRevisionRow(
	db: DbQueryClient,
	params: TediMemoryRevisionParams,
): Promise<TediMemoryDocumentRow | null> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	const [row] = await db
		.select()
		.from(tediMemoryDocuments)
		.where(revisionScope(db, params))
		.limit(1);
	return row ?? null;
}

/**
 * Store a review on a revision unless it changed since `previous` was read.
 * With `fenced`, a shared write is refused once the organization has moved.
 */
export async function saveTediMemoryRevisionReview(
	db: DbQueryClient,
	params: TediMemoryRevisionParams & {
		previous: MemoryRevision | null;
		next: MemoryRevision;
	},
	options: { fenced: boolean },
): Promise<boolean> {
	const tediMemoryDocuments = coreTable(db, schemaTediMemoryDocuments);
	const save = db
		.update(tediMemoryDocuments)
		.set({ revision: params.next })
		.where(
			and(
				revisionScope(db, params),
				params.previous === null
					? isNull(tediMemoryDocuments.revision)
					: coreStore(db) === "postgres"
						? sql`${tediMemoryDocuments.revision} = ${jsonParameter(db, params.previous)}`
						: sql`${tediMemoryDocuments.revision} = ${JSON.stringify(params.previous)}`,
				options.fenced
					? notExists(movedOffShared(db, params.organizationId))
					: undefined,
			),
		)
		.returning({ id: tediMemoryDocuments.id });
	const results = await db.batch(
		batchNonEmpty([
			...(options.fenced ? routeLock(db, params.organizationId, "write") : []),
			save,
		]),
	);
	const [saved] = results.at(-1) as { id: string }[];
	if (saved) return true;
	if (
		options.fenced &&
		(await getTediMemoryStoreRoute(db, params.organizationId)) !== "shared"
	)
		throw new Error(TEDI_MEMORY_MOVING_MESSAGE);
	return false;
}
