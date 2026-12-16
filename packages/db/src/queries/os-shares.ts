import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, changedRows, coreStore } from "../core-store/dialect";
import { batchNonEmpty, chunkForBoundParams } from "../utils/batch";
import type { TenantStoreDb } from "./durable-sqlite/tenant-store";
import type { DbQueryClient } from "../query-client";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import {
	type NewOsShareLinkRow,
	type OsShareLinkRow,
	type OsShareSessionRow,
	osShareLinks as d1OsShareLinks,
	osShareSessions as d1OsShareSessions,
	osShareSkillReadGrants as d1OsShareSkillReadGrants,
	type NewOsShareSkillReadGrantRow,
} from "../schema/os-shares";

export interface OsShareLinkScopeParams {
	organizationId: string;
	shareLinkId: string;
}

export interface OsShareResourceScopeParams {
	organizationId: string;
	resourceType: OsShareLinkRow["resourceType"];
	resourceId: string;
}

/** Serialize redemption with policy changes before their statement snapshots. */
function buildOsShareLinkLockStatements(
	db: DbQueryClient,
	params: { shareLinkId: string; organizationId?: string },
) {
	if (coreStore(db) !== "postgres") return [];
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const scope = and(
		eq(osShareLinks.id, params.shareLinkId),
		params.organizationId === undefined
			? undefined
			: eq(osShareLinks.organizationId, params.organizationId),
	);
	return [
		db
			.select({ lock: sql<number>`1`.as("lock") })
			.from(
				sql`(select ${osShareLinks.id} from ${osShareLinks} where ${scope} for update) as locked_share`,
			),
	];
}

export async function getOsShareGrantApprover(
	db: DbQueryClient,
	organizationId: string,
	userId: string,
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const [row] = await db
		.select()
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.userId, userId),
			),
		)
		.limit(1);
	return row;
}

export async function getOsShareSkillReadGrant(
	db: DbQueryClient | TenantStoreDb,
	params: OsShareLinkScopeParams & {
		workspaceId?: string;
		gadgetId: string;
		slot: string;
	},
) {
	const osShareSkillReadGrants = coreTable(db, d1OsShareSkillReadGrants);
	const [row] = await db
		.select()
		.from(osShareSkillReadGrants)
		.where(
			and(
				eq(osShareSkillReadGrants.organizationId, params.organizationId),
				eq(osShareSkillReadGrants.shareLinkId, params.shareLinkId),
				eq(osShareSkillReadGrants.gadgetId, params.gadgetId),
				params.workspaceId === undefined
					? undefined
					: eq(osShareSkillReadGrants.workspaceId, params.workspaceId),
				eq(osShareSkillReadGrants.slot, params.slot),
				isNull(osShareSkillReadGrants.revokedAt),
			),
		)
		.limit(1);
	return row;
}

export function buildSetOsShareSkillReadGrantStatements(
	db: DbQueryClient | TenantStoreDb,
	scope: OsShareLinkScopeParams & { workspaceId?: string },
	grants: readonly NewOsShareSkillReadGrantRow[],
) {
	const osShareSkillReadGrants = coreTable(db, d1OsShareSkillReadGrants);
	if (
		grants.some(
			(grant) =>
				grant.organizationId !== scope.organizationId ||
				grant.shareLinkId !== scope.shareLinkId ||
				(scope.workspaceId !== undefined &&
					grant.workspaceId !== scope.workspaceId),
		)
	)
		throw new Error("Share approval scope mismatch");
	const unique = new Map<string, NewOsShareSkillReadGrantRow>();
	for (const grant of grants) {
		const key = JSON.stringify([grant.revisionId, grant.slot]);
		const previous = unique.get(key);
		unique.set(
			key,
			previous
				? {
						...previous,
						resourceId: grant.resourceId,
						providerResourceId: grant.providerResourceId,
						approvedByUserId: grant.approvedByUserId,
						approvedAt: grant.approvedAt,
						revokedAt: null,
					}
				: grant,
		);
	}
	const size = coreStore(db) === "postgres" ? Math.max(unique.size, 1) : 6;
	return [
		db
			.update(osShareSkillReadGrants)
			.set({ revokedAt: new Date().toISOString() })
			.where(
				and(
					eq(osShareSkillReadGrants.organizationId, scope.organizationId),
					eq(osShareSkillReadGrants.shareLinkId, scope.shareLinkId),
					scope.workspaceId === undefined
						? undefined
						: eq(osShareSkillReadGrants.workspaceId, scope.workspaceId),
				),
			),
		...chunkForBoundParams([...unique.values()], size).map((rows) =>
			db
				.insert(osShareSkillReadGrants)
				.values(rows)
				.onConflictDoUpdate({
					target: [
						osShareSkillReadGrants.organizationId,
						osShareSkillReadGrants.shareLinkId,
						osShareSkillReadGrants.revisionId,
						osShareSkillReadGrants.slot,
					],
					set: {
						resourceId: sql`excluded.resource_id`,
						providerResourceId: sql`excluded.provider_resource_id`,
						approvedByUserId: sql`excluded.approved_by_user_id`,
						approvedAt: sql`excluded.approved_at`,
						revokedAt: null,
					},
				}),
		),
	] as const;
}

export async function setOsShareSkillReadGrants(
	db: DbQueryClient,
	scope: OsShareLinkScopeParams & { workspaceId?: string },
	grants: readonly NewOsShareSkillReadGrantRow[],
) {
	await db.batch(buildSetOsShareSkillReadGrantStatements(db, scope, grants));
}

export async function createOsShareLink(
	db: DbQueryClient,
	link: NewOsShareLinkRow,
): Promise<OsShareLinkRow> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const [row] = await db.insert(osShareLinks).values(link).returning();
	if (!row) {
		throw new Error("OS share link insert returned no row");
	}
	return row;
}

/** All share links for one resource, newest first — revoked/expired included. */
export async function listOsShareLinks(
	db: DbQueryClient,
	params: OsShareResourceScopeParams,
): Promise<OsShareLinkRow[]> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	return db
		.select()
		.from(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.resourceType, params.resourceType),
				eq(osShareLinks.resourceId, params.resourceId),
			),
		)
		.orderBy(desc(osShareLinks.createdAt), desc(osShareLinks.id));
}

/** Which of `resourceIds` still have at least one unrevoked share link. */
export async function listOsShareResourceIdsWithActiveLinks(
	db: DbQueryClient,
	params: {
		organizationId: string;
		resourceType: OsShareLinkRow["resourceType"];
		resourceIds: string[];
	},
): Promise<Set<string>> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	if (!params.resourceIds.length) return new Set();
	const rows = await db
		.selectDistinct({ resourceId: osShareLinks.resourceId })
		.from(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.resourceType, params.resourceType),
				anyIds(db, osShareLinks.resourceId, params.resourceIds),
				isNull(osShareLinks.revokedAt),
			),
		);
	return new Set(rows.map((row) => row.resourceId));
}

/**
 * Revoke a share link, idempotently: the first revocation stamps `revoked_at`
 * and a repeat keeps the original timestamp. Returns the row, or undefined
 * when the id does not exist in the organization.
 */
export async function revokeOsShareLink(
	db: DbQueryClient,
	params: OsShareLinkScopeParams,
): Promise<OsShareLinkRow | undefined> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const osShareSessions = coreTable(db, d1OsShareSessions);
	const now = new Date().toISOString();
	const updateLink = db
		.update(osShareLinks)
		.set({
			revokedAt: sql`coalesce(${osShareLinks.revokedAt}, ${now})`,
		})
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.id, params.shareLinkId),
			),
		)
		.returning();
	const revokeSessions = db
		.update(osShareSessions)
		.set({
			revokedAt: sql`coalesce(${osShareSessions.revokedAt}, ${now})`,
		})
		.where(
			and(
				eq(osShareSessions.shareLinkId, params.shareLinkId),
				sql`exists (
					select 1 from ${osShareLinks}
					where ${osShareLinks.id} = ${params.shareLinkId}
						and ${osShareLinks.organizationId} = ${params.organizationId}
				)`,
			),
		);
	const locks = buildOsShareLinkLockStatements(db, params);
	const results = await db.batch(
		batchNonEmpty([...locks, updateLink, revokeSessions]),
	);
	const rows = results[locks.length] as OsShareLinkRow[];
	return rows[0];
}

const SHARE_ROLE_RANK = { viewer: 0, use: 1, edit: 2, build: 3 } as const;

function effectiveShareRoleRankSql(db: DbQueryClient) {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	return sql<number>`case
		when ${osShareLinks.policyMaxRole} = 'viewer' then 0
		when ${osShareLinks.policyMaxRole} = 'use' then 1
		when ${osShareLinks.policyMaxRole} = 'edit' then 2
		when ${osShareLinks.policyMaxRole} = 'build' then 3
		when ${osShareLinks.role} = 'viewer' then 0
		when ${osShareLinks.role} = 'use' then 1
		when ${osShareLinks.role} = 'edit' then 2
		else 3
	end`;
}

/**
 * Apply a stay-or-tighten policy ceiling and revoke sessions only when the
 * effective role becomes narrower. Both statements carry the same monotonic
 * predicate and run in one D1 batch, so concurrent writers cannot clear or
 * widen a ceiling and redemption cannot retain a pre-tightening session.
 */
export async function restrictOsShareLink(
	db: DbQueryClient,
	params: OsShareLinkScopeParams & {
		maxRole: NonNullable<OsShareLinkRow["policyMaxRole"]>;
		reason: string;
		now?: string;
	},
): Promise<{ share: OsShareLinkRow; revokedSessionCount: number } | undefined> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const osShareSessions = coreTable(db, d1OsShareSessions);
	const requestedRank = SHARE_ROLE_RANK[params.maxRole];
	const now = params.now ?? new Date().toISOString();
	const canStayOrTighten = and(
		eq(osShareLinks.organizationId, params.organizationId),
		eq(osShareLinks.id, params.shareLinkId),
		sql`${requestedRank} <= ${effectiveShareRoleRankSql(db)}`,
	);
	const revokeSessions = db
		.update(osShareSessions)
		.set({ revokedAt: sql`coalesce(${osShareSessions.revokedAt}, ${now})` })
		.where(
			and(
				eq(osShareSessions.shareLinkId, params.shareLinkId),
				isNull(osShareSessions.revokedAt),
				gt(osShareSessions.expiresAt, now),
				sql`exists (
					select 1 from ${osShareLinks}
					where ${canStayOrTighten}
						and ${requestedRank} < ${effectiveShareRoleRankSql(db)}
				)`,
			),
		)
		.returning({ id: osShareSessions.id });
	const updateLink = db
		.update(osShareLinks)
		.set({
			policyMaxRole: params.maxRole,
			policyReason: params.reason,
			policyRestrictedAt: now,
		})
		.where(canStayOrTighten)
		.returning();
	const locks = buildOsShareLinkLockStatements(db, params);
	const results = await db.batch(
		batchNonEmpty([...locks, revokeSessions, updateLink]),
	);
	const revokedSessions = results[locks.length] as { id: string }[];
	const rows = results[locks.length + 1] as OsShareLinkRow[];
	const share = rows[0];
	return share
		? { share, revokedSessionCount: revokedSessions.length }
		: undefined;
}

/**
 * Edit an active link's note, expiry or role in place. The token hash never
 * changes, so the link keeps redeeming. With `endSessions`, live sessions end
 * in the same batch, so none outlives a narrowed role or earlier expiry.
 * Returns undefined when the link is missing, revoked, or in another
 * organization.
 */
export async function updateOsShareLinkSettings(
	db: DbQueryClient,
	params: OsShareLinkScopeParams & {
		set: Partial<
			Pick<
				OsShareLinkRow,
				"role" | "access" | "note" | "expiresAt" | "disabledAt" | "standalone"
			>
		>;
		endSessions: boolean;
		now?: string;
	},
): Promise<{ share: OsShareLinkRow; revokedSessionCount: number } | undefined> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const osShareSessions = coreTable(db, d1OsShareSessions);
	const now = params.now ?? new Date().toISOString();
	const activeLink = and(
		eq(osShareLinks.organizationId, params.organizationId),
		eq(osShareLinks.id, params.shareLinkId),
		isNull(osShareLinks.revokedAt),
	);
	const revokeSessions = db
		.update(osShareSessions)
		.set({ revokedAt: sql`coalesce(${osShareSessions.revokedAt}, ${now})` })
		.where(
			and(
				eq(osShareSessions.shareLinkId, params.shareLinkId),
				isNull(osShareSessions.revokedAt),
				gt(osShareSessions.expiresAt, now),
				sql`exists (select 1 from ${osShareLinks} where ${activeLink})`,
			),
		)
		.returning({ id: osShareSessions.id });
	const updateLink = db
		.update(osShareLinks)
		.set(params.set)
		.where(activeLink)
		.returning();
	const locks = buildOsShareLinkLockStatements(db, params);
	if (!params.endSessions) {
		const rows = locks.length
			? ((await db.batch(batchNonEmpty([...locks, updateLink])))[
					locks.length
				] as OsShareLinkRow[])
			: await updateLink;
		const [share] = rows;
		return share ? { share, revokedSessionCount: 0 } : undefined;
	}
	const results = await db.batch(
		batchNonEmpty([...locks, revokeSessions, updateLink]),
	);
	const revokedSessions = results[locks.length] as { id: string }[];
	const rows = results[locks.length + 1] as OsShareLinkRow[];
	const share = rows[0];
	return share
		? { share, revokedSessionCount: revokedSessions.length }
		: undefined;
}

/**
 * Resolve a share link by its token hash — deliberately NOT org-scoped: the
 * token is the capability. Returns the row whatever its revoked/expired state;
 * the caller decides how to refuse.
 */
export async function getOsShareLinkByTokenHash(
	db: DbQueryClient,
	tokenHash: string,
): Promise<OsShareLinkRow | undefined> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const [row] = await db
		.select()
		.from(osShareLinks)
		.where(eq(osShareLinks.tokenHash, tokenHash))
		.limit(1);
	return row;
}

/**
 * Resolve a link by its permanent public id (the `/s/<id>` path) — not
 * org-scoped, because the visitor has no organization yet; the caller proves
 * the host matches the link's organization before answering.
 */
export async function getOsShareLinkByPublicId(
	db: DbQueryClient,
	publicId: string,
): Promise<OsShareLinkRow | undefined> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const [row] = await db
		.select()
		.from(osShareLinks)
		.where(eq(osShareLinks.publicId, publicId))
		.limit(1);
	return row;
}

/** Resolve a link by id for a session read. */
export async function getOsShareLinkById(
	db: DbQueryClient,
	shareLinkId: string,
): Promise<OsShareLinkRow | undefined> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const [row] = await db
		.select()
		.from(osShareLinks)
		.where(eq(osShareLinks.id, shareLinkId))
		.limit(1);
	return row;
}

export async function getScopedOsShareLink(
	db: DbQueryClient,
	params: OsShareLinkScopeParams,
): Promise<OsShareLinkRow | undefined> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const [row] = await db
		.select()
		.from(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.id, params.shareLinkId),
			),
		)
		.limit(1);
	return row;
}

export async function deleteOsShareLink(
	db: DbQueryClient,
	params: OsShareLinkScopeParams,
): Promise<boolean> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const result = await db
		.delete(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.id, params.shareLinkId),
			),
		)
		.returning({ id: osShareLinks.id });
	return changedRows(result) > 0;
}

/**
 * Mint a hash-only viewer session only while its link is live.
 * The INSERT..SELECT predicate makes link validation and session creation one
 * D1 statement, so revocation cannot interleave between them.
 */
export async function createOsShareSession(
	db: DbQueryClient,
	params: {
		id: string;
		sessionTokenHash: string;
		verifiedEmail?: string | null;
		createdAt: string;
		lastSeenAt: string;
		expiresAt: string;
		linkId: string;
		expectedEffectiveRole: NonNullable<OsShareLinkRow["policyMaxRole"]>;
		now: string;
	},
): Promise<OsShareSessionRow | undefined> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const osShareSessions = coreTable(db, d1OsShareSessions);
	const insertSession = db
		.insert(osShareSessions)
		.select(
			db
				.select({
					id: sql<string>`${params.id}`.as("id"),
					shareLinkId: sql<string>`${osShareLinks.id}`.as("share_link_id"),
					sessionTokenHash: sql<string>`${params.sessionTokenHash}`.as(
						"session_token_hash",
					),
					verifiedEmail: sql<string | null>`${params.verifiedEmail ?? null}`.as(
						"verified_email",
					),
					createdAt: sql<string>`${params.createdAt}`.as("created_at"),
					lastSeenAt: sql<string>`${params.lastSeenAt}`.as("last_seen_at"),
					expiresAt: sql<string>`${params.expiresAt}`.as("expires_at"),
					revokedAt: sql<string | null>`${null}`.as("revoked_at"),
				})
				.from(osShareLinks)
				.where(
					and(
						eq(osShareLinks.id, params.linkId),
						isNull(osShareLinks.revokedAt),
						isNull(osShareLinks.disabledAt),
						sql`(${osShareLinks.expiresAt} is null or ${osShareLinks.expiresAt} > ${params.now})`,
						sql`${SHARE_ROLE_RANK[params.expectedEffectiveRole]} = ${effectiveShareRoleRankSql(db)}`,
					),
				),
		)
		.returning();
	const locks = buildOsShareLinkLockStatements(db, {
		shareLinkId: params.linkId,
	});
	const rows = locks.length
		? ((await db.batch(batchNonEmpty([...locks, insertSession])))[
				locks.length
			] as OsShareSessionRow[])
		: await insertSession;
	const [row] = rows;
	return row;
}
