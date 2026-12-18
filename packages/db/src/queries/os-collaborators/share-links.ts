import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type OsWorkspaceShareLinkRow,
	osWorkspaceShareKeys as d1OsWorkspaceShareKeys,
	osWorkspaceShareLinks as d1OsWorkspaceShareLinks,
} from "../../schema/os-collaborators";
import { batchNonEmpty } from "../../utils/batch";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import {
	buildOsWorkspaceGrantStatements,
	type OsWorkspaceEdgeInput,
} from "./access-grants";
import type {
	OsCollaboratorRole,
	OsWorkspaceGraphScopeParams,
} from "./permission-graph";

type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

/**
 * Revoke a link by flag (edges keep pointing at it), delete its keys so none
 * redeems, and write re-rooting edges, in one batch.
 */
export async function revokeOsWorkspaceShareLink(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		linkId: string;
		keepEdges: OsWorkspaceEdgeInput[];
		now: string;
	},
): Promise<void> {
	const osWorkspaceShareLinks = coreTable(db, d1OsWorkspaceShareLinks);
	const osWorkspaceShareKeys = coreTable(db, d1OsWorkspaceShareKeys);
	const scoped = and(
		eq(osWorkspaceShareLinks.organizationId, params.organizationId),
		eq(osWorkspaceShareLinks.workspaceId, params.workspaceId),
		eq(osWorkspaceShareLinks.id, params.linkId),
	);
	await db.batch([
		db
			.update(osWorkspaceShareLinks)
			.set({
				revokedAt: sql`coalesce(${osWorkspaceShareLinks.revokedAt}, ${params.now})`,
			})
			.where(scoped),
		db
			.delete(osWorkspaceShareKeys)
			.where(
				and(
					eq(osWorkspaceShareKeys.linkId, params.linkId),
					sql`exists (select 1 from ${osWorkspaceShareLinks} where ${scoped})`,
				),
			),
		...buildOsWorkspaceGrantStatements(
			db,
			params,
			params.keepEdges,
			params.now,
		),
	] as Batch);
	await announceOsWorkspaceChange(db, params.workspaceId, "access");
}

export async function createOsWorkspaceShareLink(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		id: string;
		creatorUserId: string;
		role: OsCollaboratorRole;
		label: string | null;
		keyHash: string;
		now: string;
	},
): Promise<OsWorkspaceShareLinkRow> {
	const osWorkspaceShareLinks = coreTable(db, d1OsWorkspaceShareLinks);
	const osWorkspaceShareKeys = coreTable(db, d1OsWorkspaceShareKeys);
	const [links] = await db.batch([
		db
			.insert(osWorkspaceShareLinks)
			.values({
				id: params.id,
				organizationId: params.organizationId,
				workspaceId: params.workspaceId,
				creatorUserId: params.creatorUserId,
				role: params.role,
				label: params.label,
				createdAt: params.now,
			})
			.returning(),
		db.insert(osWorkspaceShareKeys).values({
			keyHash: params.keyHash,
			linkId: params.id,
			createdAt: params.now,
		}),
	]);
	const link = links[0];
	if (!link) throw new Error("Share link insert returned no row");
	return link;
}

/**
 * Mint a key for a person's default link: their active link without a label
 * at this role. The first call makes the link; later calls return the same
 * one, the oldest when earlier data left several. One batch, so two calls at
 * once cannot leave the person with two.
 */
export async function createOrReuseOsWorkspaceDefaultShareLink(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		id: string;
		creatorUserId: string;
		role: OsCollaboratorRole;
		keyHash: string;
		now: string;
	},
): Promise<OsWorkspaceShareLinkRow> {
	const osWorkspaceShareLinks = coreTable(db, d1OsWorkspaceShareLinks);
	const osWorkspaceShareKeys = coreTable(db, d1OsWorkspaceShareKeys);
	const isDefault = and(
		eq(osWorkspaceShareLinks.organizationId, params.organizationId),
		eq(osWorkspaceShareLinks.workspaceId, params.workspaceId),
		eq(osWorkspaceShareLinks.creatorUserId, params.creatorUserId),
		eq(osWorkspaceShareLinks.role, params.role),
		isNull(osWorkspaceShareLinks.label),
		isNull(osWorkspaceShareLinks.revokedAt),
	);
	const oldest = [
		asc(osWorkspaceShareLinks.createdAt),
		asc(osWorkspaceShareLinks.id),
	] as const;
	// Serialize default-link creation for this owner/role, as D1 does for
	// writes. Keep the lock and all dependent statements in one round trip.
	const lock =
		coreStore(db) === "postgres"
			? [
					db
						.select({
							lock: sql`pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["workspace-default-share", params.organizationId, params.workspaceId, params.creatorUserId, params.role])}, 0))`,
						})
						.from(sql`(select 1) as lock_scope`),
				]
			: [];
	const results = await db.batch(
		batchNonEmpty([
			...lock,
			db.insert(osWorkspaceShareLinks).values({
				id: params.id,
				organizationId: params.organizationId,
				workspaceId: params.workspaceId,
				creatorUserId: params.creatorUserId,
				role: params.role,
				label: null,
				createdAt: params.now,
			}),
			// The new row goes again when the person already had a default link.
			db
				.delete(osWorkspaceShareLinks)
				.where(
					and(
						eq(osWorkspaceShareLinks.id, params.id),
						sql`exists (select 1 from ${osWorkspaceShareLinks} as earlier where earlier.organization_id = ${params.organizationId} and earlier.workspace_id = ${params.workspaceId} and earlier.creator_user_id = ${params.creatorUserId} and earlier.role = ${params.role} and earlier.label is null and earlier.revoked_at is null and earlier.id <> ${params.id})`,
					),
				),
			db.insert(osWorkspaceShareKeys).select(
				db
					.select({
						keyHash: sql<string>`${params.keyHash}`.as("key_hash"),
						linkId: osWorkspaceShareLinks.id,
						createdAt: sql<string>`${params.now}`.as("created_at"),
					})
					.from(osWorkspaceShareLinks)
					.where(isDefault)
					.orderBy(...oldest)
					.limit(1),
			),
			db
				.select()
				.from(osWorkspaceShareLinks)
				.where(isDefault)
				.orderBy(...oldest)
				.limit(1),
		]),
	);
	const link = (results[lock.length + 3] as OsWorkspaceShareLinkRow[])[0];
	if (!link) throw new Error("Default share link was not stored");
	return link;
}

/** Change an active link's label or role; undefined when missing or revoked. */
export async function updateOsWorkspaceShareLink(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		linkId: string;
		set: { role?: OsCollaboratorRole; label?: string | null };
	},
): Promise<OsWorkspaceShareLinkRow | undefined> {
	const osWorkspaceShareLinks = coreTable(db, d1OsWorkspaceShareLinks);
	const [row] = await db
		.update(osWorkspaceShareLinks)
		.set(params.set)
		.where(
			and(
				eq(osWorkspaceShareLinks.organizationId, params.organizationId),
				eq(osWorkspaceShareLinks.workspaceId, params.workspaceId),
				eq(osWorkspaceShareLinks.id, params.linkId),
				isNull(osWorkspaceShareLinks.revokedAt),
			),
		)
		.returning();
	if (row) await announceOsWorkspaceChange(db, params.workspaceId, "access");
	return row;
}

/** Mint another key for an active link; returns false when it is revoked. */
export async function addOsWorkspaceShareKey(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		linkId: string;
		keyHash: string;
		now: string;
	},
): Promise<boolean> {
	const osWorkspaceShareLinks = coreTable(db, d1OsWorkspaceShareLinks);
	const osWorkspaceShareKeys = coreTable(db, d1OsWorkspaceShareKeys);
	const result = await db
		.insert(osWorkspaceShareKeys)
		.select(
			db
				.select({
					keyHash: sql<string>`${params.keyHash}`.as("key_hash"),
					linkId: osWorkspaceShareLinks.id,
					createdAt: sql<string>`${params.now}`.as("created_at"),
				})
				.from(osWorkspaceShareLinks)
				.where(
					and(
						eq(osWorkspaceShareLinks.organizationId, params.organizationId),
						eq(osWorkspaceShareLinks.workspaceId, params.workspaceId),
						eq(osWorkspaceShareLinks.id, params.linkId),
						isNull(osWorkspaceShareLinks.revokedAt),
					),
				),
		)
		.returning({ keyHash: osWorkspaceShareKeys.keyHash });
	return result.length > 0;
}

/** The active link a key belongs to, if the key is known and not revoked. */
export async function getActiveOsWorkspaceShareLinkByKeyHash(
	db: DbQueryClient,
	params: { workspaceId: string; keyHash: string },
): Promise<OsWorkspaceShareLinkRow | undefined> {
	const osWorkspaceShareLinks = coreTable(db, d1OsWorkspaceShareLinks);
	const osWorkspaceShareKeys = coreTable(db, d1OsWorkspaceShareKeys);
	const [row] = await db
		.select({ link: osWorkspaceShareLinks })
		.from(osWorkspaceShareKeys)
		.innerJoin(
			osWorkspaceShareLinks,
			eq(osWorkspaceShareLinks.id, osWorkspaceShareKeys.linkId),
		)
		.where(
			and(
				eq(osWorkspaceShareKeys.keyHash, params.keyHash),
				eq(osWorkspaceShareLinks.workspaceId, params.workspaceId),
				isNull(osWorkspaceShareLinks.revokedAt),
			),
		)
		.limit(1);
	return row?.link;
}
