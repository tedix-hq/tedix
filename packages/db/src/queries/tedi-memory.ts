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
import { coreStore, jsonParameter } from "../core-store/dialect";
import {
	type TediMemoryAuthorType,
	type TediMemoryDocumentKind,
	type TediMemoryDocumentRow,
	type TediMemoryStorePlane,
	tediMemoryDocuments as schemaTediMemoryDocuments,
	tediMemoryStoreRoutes as schemaTediMemoryStoreRoutes,
} from "../schema/tedi-memory";
import { tedis as schemaTedis } from "../schema/tedis";

/** Thrown, and sent across the owner RPC, while an organization's memory moves stores. */
export const TEDI_MEMORY_MOVING_MESSAGE =
	"This tedi memory is moving between stores. Try again shortly.";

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
	const [saved] = await db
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
	const [inserted, undone] = await db.batch([
		db
			.insert(tediMemoryDocuments)
			.values({
				id: params.id,
				organizationId: params.organizationId,
				tediId: params.tediId,
				kind: params.kind,
				name: params.name,
				version,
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
	]);
	if (undone.length > 0) throw new Error(TEDI_MEMORY_MOVING_MESSAGE);
	return inserted.length === 1;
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

/** Active tedis, in any organization, with runtime activity since `since`. */
export async function listRecentlyActiveTedis(
	db: DbQueryClient,
	params: { since: string; limit: number },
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
		.where(
			and(eq(tedis.status, "active"), gt(tedis.lastActivityAt, params.since)),
		)
		.orderBy(desc(tedis.lastActivityAt))
		.limit(params.limit);
}

/** Where the organization's tedi memory is authoritative; no row is the shared store. */
export async function getTediMemoryStoreRoute(
	db: DbQueryClient,
	organizationId: string,
): Promise<TediMemoryStorePlane> {
	const routes = coreTable(db, schemaTediMemoryStoreRoutes);
	const [row] = await db
		.select({ plane: routes.plane })
		.from(routes)
		.where(eq(routes.organizationId, organizationId))
		.limit(1);
	return row?.plane ?? "shared";
}

/** Compare-and-set the route; false when it is no longer at `from`. */
export async function moveTediMemoryStoreRoute(
	db: DbQueryClient,
	params: {
		organizationId: string;
		from: TediMemoryStorePlane;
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
	if (params.from !== "shared") {
		const updated = await db
			.update(routes)
			.set(values)
			.where(
				and(
					eq(routes.organizationId, params.organizationId),
					eq(routes.plane, params.from),
				),
			)
			.returning({ organizationId: routes.organizationId });
		return updated.length === 1;
	}
	// No row is the shared plane, so only a move from it may create one.
	const stored = await db
		.insert(routes)
		.values({ organizationId: params.organizationId, ...values })
		.onConflictDoUpdate({
			target: routes.organizationId,
			set: values,
			setWhere: eq(routes.plane, "shared"),
		})
		.returning({ organizationId: routes.organizationId });
	return stored.length === 1;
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
