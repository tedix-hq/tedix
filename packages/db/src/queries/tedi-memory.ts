/**
 * A tedi's own memory: one core document and named notes, kept as versions.
 * Every statement is scoped to one organization and one tedi.
 */

import type { MemoryRevision } from "@tedix/agent-governance/types";
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	lte,
	ne,
	notExists,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { batchNonEmpty, chunkForBoundParams } from "../utils/batch";
import {
	booleanValue,
	coreStore,
	jsonParameter,
	jsonRead,
	jsonType,
} from "../core-store/dialect";
import {
	type TediMemoryAuthorType,
	type TediMemoryDocumentKind,
	type TediMemoryDocumentRow,
	type NewTediMemoryDocumentRow,
	type TediMemoryStorePlane,
	tediMemoryDocuments as schemaTediMemoryDocuments,
	tediMemoryStoreRoutes as schemaTediMemoryStoreRoutes,
} from "../schema/tedi-memory";
import { tedis as schemaTedis } from "../schema/tedis";

/** Thrown, and sent across the owner RPC, while an organization's memory moves stores. */
export const TEDI_MEMORY_MOVING_MESSAGE =
	"This tedi memory is moving between stores. Try again shortly.";

/**
 * On Postgres, shared document writes hold the organization's route lock in
 * shared mode and route changes hold it alone. A change therefore waits for
 * writes that already passed their route check, and later writes see the new
 * route. D1 runs one batch at a time, so it needs no lock.
 */
function routeLock(
	db: DbQueryClient,
	organizationId: string,
	mode: "write" | "move",
) {
	if (coreStore(db) !== "postgres") return [];
	const lock = sql.raw(
		mode === "move" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared",
	);
	const key = `tedi-memory-route:${organizationId}`;
	return [
		db
			.select({
				routeLock: sql`${lock}(hashtextextended(${key}, 0))`.as("route_lock"),
			})
			.from(sql`(select 1) as route_lock_scope`),
	];
}

/** Shared writes are fenced once the organization leaves the shared plane. */
function movedOffShared(db: DbQueryClient, organizationId: string) {
	const routes = coreTable(db, schemaTediMemoryStoreRoutes);
	return db
		.select({ fenced: sql`1`.as("fenced") })
		.from(routes)
		.where(
			and(
				eq(routes.organizationId, organizationId),
				ne(routes.plane, "shared"),
			),
		);
}

/** The name the core document is stored under. */
export const TEDI_CORE_MEMORY_NAME = "core";

export interface TediMemoryDocumentParams {
	organizationId: string;
	tediId: string;
	kind: TediMemoryDocumentKind;
	name: string;
}

function documentScope(db: DbQueryClient, params: TediMemoryDocumentParams) {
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

function recentlyActiveTediFilter(
	db: DbQueryClient,
	tedis: typeof schemaTedis,
	params: { since: string },
) {
	// Reflection is off only when `runtime_overrides.memoryReflection` is the
	// boolean false, matching `memoryReflectionEnabled`.
	const path = ["memoryReflection"];
	const reflectionOff = sql`coalesce(${jsonType(db, tedis.runtimeOverrides, path)} = 'boolean' AND ${jsonRead(db, tedis.runtimeOverrides, path, "boolean")} = ${booleanValue(db, false)}, ${booleanValue(db, false)})`;
	return and(
		eq(tedis.status, "active"),
		gt(tedis.lastActivityAt, params.since),
		sql`NOT ${reflectionOff}`,
	);
}

/**
 * Active tedis, in any organization, with runtime activity since `since`
 * whose memory reflection is not turned off, in a stable order (by id) so a
 * caller can page through all of them across runs with `offset`.
 */
export async function listReflectionTedis(
	db: DbQueryClient,
	params: { since: string; limit: number; offset?: number },
) {
	const tedis = coreTable(db, schemaTedis);
	return db
		.select({
			orgId: tedis.organizationId,
			tediId: tedis.id,
			slug: tedis.slug,
			runtimeOverrides: tedis.runtimeOverrides,
		})
		.from(tedis)
		.where(recentlyActiveTediFilter(db, tedis, params))
		.orderBy(asc(tedis.id))
		.limit(params.limit)
		.offset(params.offset ?? 0);
}

export async function countReflectionTedis(
	db: DbQueryClient,
	params: { since: string },
): Promise<number> {
	const tedis = coreTable(db, schemaTedis);
	const [row] = await db
		.select({ total: sql<number>`count(*)`.mapWith(Number) })
		.from(tedis)
		.where(recentlyActiveTediFilter(db, tedis, params));
	return row?.total ?? 0;
}

/**
 * Where an organization's tedi memory is authoritative, and the move that
 * holds it. `claim` is the route's updatedAt: each move takes the route with
 * a later time and checks it at every later step. No row is the shared store.
 */
export interface TediMemoryStoreRoute {
	plane: TediMemoryStorePlane;
	claim: string | null;
}

export async function readTediMemoryStoreRoute(
	db: DbQueryClient,
	organizationId: string,
): Promise<TediMemoryStoreRoute> {
	const routes = coreTable(db, schemaTediMemoryStoreRoutes);
	const [row] = await db
		.select({ plane: routes.plane, claim: routes.updatedAt })
		.from(routes)
		.where(eq(routes.organizationId, organizationId))
		.limit(1);
	return row ?? { plane: "shared", claim: null };
}

export async function getTediMemoryStoreRoute(
	db: DbQueryClient,
	organizationId: string,
): Promise<TediMemoryStorePlane> {
	return (await readTediMemoryStoreRoute(db, organizationId)).plane;
}

/**
 * Compare-and-set the route; false when it is no longer at `from` with
 * `fromClaim`. Leaving the shared plane needs no claim: only one move can.
 * The new claim is `updatedAt`. On Postgres the change waits for shared
 * writes in flight.
 */
export async function moveTediMemoryStoreRoute(
	db: DbQueryClient,
	params: {
		organizationId: string;
		from: TediMemoryStorePlane;
		fromClaim: string | null;
		to: TediMemoryStorePlane;
		updatedBy: string;
		updatedAt: string;
		parityDigest?: string | null;
	},
): Promise<boolean> {
	const routes = coreTable(db, schemaTediMemoryStoreRoutes);
	const values = {
		plane: params.to,
		updatedBy: params.updatedBy,
		updatedAt: params.updatedAt,
		parityDigest: params.parityDigest ?? null,
	};
	if (params.from !== "shared" && params.fromClaim === null) return false;
	const change =
		params.from !== "shared"
			? db
					.update(routes)
					.set(values)
					.where(
						and(
							eq(routes.organizationId, params.organizationId),
							eq(routes.plane, params.from),
							eq(routes.updatedAt, params.fromClaim!),
						),
					)
					.returning({ organizationId: routes.organizationId })
			: // No row is the shared plane, so only a move from it may create one.
				db
					.insert(routes)
					.values({ organizationId: params.organizationId, ...values })
					.onConflictDoUpdate({
						target: routes.organizationId,
						set: values,
						setWhere: eq(routes.plane, "shared"),
					})
					.returning({ organizationId: routes.organizationId });
	const results = await db.batch(
		batchNonEmpty([...routeLock(db, params.organizationId, "move"), change]),
	);
	return (results.at(-1) as unknown[]).length === 1;
}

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
