import {
	and,
	desc,
	eq,
	getColumns,
	gt,
	inArray,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import { anyIds } from "../core-store/pg-sql";
import { batchNonEmpty } from "../utils/batch";
import { activeHumanMembership, memberWithSubject } from "./member-subject";
import type { DbQueryClient } from "../query-client";
import { organizationMembers } from "../schema-pg/tables/access";
import {
	osShareLinkInvitees,
	osShareLinks,
	osShareSessions,
	osShareSkillReadGrants,
} from "../schema-pg/tables/workspaces";
import type {
	NewOsShareLinkRow,
	NewOsShareLinkInviteeRow,
	OsShareLinkRow,
	OsShareSessionRow,
	NewOsShareSkillReadGrantRow,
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

export const shareCreatorIsActive = () =>
	or(
		sql`${osShareLinks.createdByKind} <> 'user'`,
		activeHumanMembership(
			osShareLinks.organizationId,
			osShareLinks.createdById,
		),
	);

export function buildActiveShareCountStatement(
	db: DbQueryClient,
	params: OsShareResourceScopeParams,
) {
	return db
		.select({ count: sql<number>`count(*)`.mapWith(Number) })
		.from(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.resourceType, params.resourceType),
				eq(osShareLinks.resourceId, params.resourceId),
				isNull(osShareLinks.revokedAt),
				isNull(osShareLinks.disabledAt),
				shareCreatorIsActive(),
				or(
					isNull(osShareLinks.expiresAt),
					gt(osShareLinks.expiresAt, new Date().toISOString()),
				),
			),
		);
}

/** Serialize redemption with policy changes before their statement snapshots. */
function buildOsShareLinkLockStatements(
	db: DbQueryClient,
	params: { shareLinkId: string; organizationId?: string },
) {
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
	const [row] = await db
		.select(memberWithSubject)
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
	db: DbQueryClient,
	params: OsShareLinkScopeParams & {
		workspaceId?: string;
		gadgetId: string;
		slot: string;
	},
) {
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

/** Check each grant against the link and keep one per revision and slot, the last given. */
export function uniqueOsShareSkillReadGrants(
	scope: OsShareLinkScopeParams & { workspaceId?: string },
	grants: readonly NewOsShareSkillReadGrantRow[],
): NewOsShareSkillReadGrantRow[] {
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
	return [...unique.values()];
}

export async function setOsShareSkillReadGrants(
	db: DbQueryClient,
	scope: OsShareLinkScopeParams & { workspaceId?: string },
	grants: readonly NewOsShareSkillReadGrantRow[],
) {
	const unique = uniqueOsShareSkillReadGrants(scope, grants);
	const revoke = db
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
		);
	if (!unique.length) {
		await revoke;
		return;
	}
	await db.batch([
		revoke,
		db
			.insert(osShareSkillReadGrants)
			.values(unique)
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
	]);
}

export async function createOsShareLink(
	db: DbQueryClient,
	link: NewOsShareLinkRow,
): Promise<OsShareLinkRow> {
	const [row] = await db.insert(osShareLinks).values(link).returning();
	if (!row) {
		throw new Error("OS share link insert returned no row");
	}
	return row;
}

export async function createOsShareLinkWithInvitee(
	db: DbQueryClient,
	link: NewOsShareLinkRow,
	invitee: Omit<NewOsShareLinkInviteeRow, "organizationId" | "shareLinkId">,
): Promise<OsShareLinkRow> {
	const [[row]] = await db.batch([
		db.insert(osShareLinks).values(link).returning(),
		db.insert(osShareLinkInvitees).values({
			...invitee,
			organizationId: link.organizationId,
			shareLinkId: link.id,
		}),
	]);
	if (!row) throw new Error("OS share link insert returned no row");
	return row;
}

/** All share links for one resource, newest first — revoked/expired included. */
export async function listOsShareLinks(
	db: DbQueryClient,
	params: OsShareResourceScopeParams,
): Promise<OsShareLinkRow[]> {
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

/**
 * One person's file links that anyone with the address can still open,
 * newest first, with when each was last opened. Previews are not opens.
 */
export async function listOsPublicFileShareLinks(
	db: DbQueryClient,
	params: {
		organizationId: string;
		createdByKind: OsShareLinkRow["createdByKind"];
		createdById: string;
		now: string;
		limit: number;
	},
): Promise<{ link: OsShareLinkRow; lastOpenedAt: string | null }[]> {
	return db
		.select({
			link: getColumns(osShareLinks),
			lastOpenedAt: sql<string | null>`(
				select max(${osShareSessions.createdAt}) from ${osShareSessions}
				where ${osShareSessions.shareLinkId} = ${osShareLinks.id}
					and ${osShareSessions.preview} = false
			)`.as("last_opened_at"),
		})
		.from(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.resourceType, "output"),
				eq(osShareLinks.access, "anyone_with_link"),
				eq(osShareLinks.createdByKind, params.createdByKind),
				eq(osShareLinks.createdById, params.createdById),
				isNull(osShareLinks.revokedAt),
				isNull(osShareLinks.disabledAt),
				sql`(${osShareLinks.expiresAt} is null or ${osShareLinks.expiresAt} > ${params.now})`,
			),
		)
		.orderBy(desc(osShareLinks.createdAt), desc(osShareLinks.id))
		.limit(params.limit);
}

/** Folder links of the workspace for `from` and the folders inside it. */
function folderLinks(
	scope: { organizationId: string; workspaceId: string },
	from: string,
) {
	return and(
		eq(osShareLinks.organizationId, scope.organizationId),
		eq(osShareLinks.resourceType, "folder"),
		eq(osShareLinks.resourceId, scope.workspaceId),
		sql`(${osShareLinks.folderPath} = ${from} or starts_with(${osShareLinks.folderPath}, ${`${from}/`}))`,
	);
}

/** Links to a folder, and to folders inside it, follow its new name. */
export async function moveOsShareFolderLinks(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string },
	from: string,
	to: string,
): Promise<void> {
	await db
		.update(osShareLinks)
		.set({
			folderPath: sql`${to}::text || substr(${osShareLinks.folderPath}, length(${from}::text) + 1)`,
		})
		.where(folderLinks(scope, from));
}

/**
 * A deleted folder's links stop for good, so a later folder of the same name
 * is not shared with the people who could open the old one.
 */
export async function revokeOsShareFolderLinks(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string },
	path: string,
): Promise<void> {
	await db
		.update(osShareLinks)
		.set({ revokedAt: new Date().toISOString() })
		.where(and(folderLinks(scope, path), isNull(osShareLinks.revokedAt)));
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
	if (!params.resourceIds.length) return new Set();
	const rows = await db
		.selectDistinct({ resourceId: osShareLinks.resourceId })
		.from(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.resourceType, params.resourceType),
				anyIds(osShareLinks.resourceId, params.resourceIds),
				isNull(osShareLinks.revokedAt),
			),
		);
	return new Set(rows.map((row) => row.resourceId));
}

/** Whether any share link opens a file: its own, its workspace's or a folder's. */
export async function hasOsShareLinkToOutput(
	db: DbQueryClient,
	params: { organizationId: string; workspaceId: string; outputId: string },
): Promise<boolean> {
	const [row] = await db
		.select({ id: osShareLinks.id })
		.from(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				isNull(osShareLinks.revokedAt),
				or(
					and(
						eq(osShareLinks.resourceType, "output"),
						eq(osShareLinks.resourceId, params.outputId),
					),
					and(
						inArray(osShareLinks.resourceType, ["workspace", "folder"]),
						eq(osShareLinks.resourceId, params.workspaceId),
					),
				),
			),
		)
		.limit(1);
	return row !== undefined;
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

function effectiveShareRoleRankSql() {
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
 * predicate and run in one batch, so concurrent writers cannot clear or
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
	const requestedRank = SHARE_ROLE_RANK[params.maxRole];
	const now = params.now ?? new Date().toISOString();
	const canStayOrTighten = and(
		eq(osShareLinks.organizationId, params.organizationId),
		eq(osShareLinks.id, params.shareLinkId),
		sql`${requestedRank} <= ${effectiveShareRoleRankSql()}`,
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
						and ${requestedRank} < ${effectiveShareRoleRankSql()}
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
				| "role"
				| "access"
				| "note"
				| "expiresAt"
				| "disabledAt"
				| "standalone"
				| "passwordHash"
			>
		>;
		endSessions: boolean;
		now?: string;
	},
): Promise<{ share: OsShareLinkRow; revokedSessionCount: number } | undefined> {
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
	const [row] = await db
		.select()
		.from(osShareLinks)
		.where(and(eq(osShareLinks.tokenHash, tokenHash), shareCreatorIsActive()))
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
	const [row] = await db
		.select()
		.from(osShareLinks)
		.where(and(eq(osShareLinks.publicId, publicId), shareCreatorIsActive()))
		.limit(1);
	return row;
}

/** Resolve a link by id for a session read. */
export async function getOsShareLinkById(
	db: DbQueryClient,
	shareLinkId: string,
): Promise<OsShareLinkRow | undefined> {
	const [row] = await db
		.select()
		.from(osShareLinks)
		.where(and(eq(osShareLinks.id, shareLinkId), shareCreatorIsActive()))
		.limit(1);
	return row;
}

export async function getScopedOsShareLink(
	db: DbQueryClient,
	params: OsShareLinkScopeParams,
): Promise<OsShareLinkRow | undefined> {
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
	const result = await db
		.delete(osShareLinks)
		.where(
			and(
				eq(osShareLinks.organizationId, params.organizationId),
				eq(osShareLinks.id, params.shareLinkId),
			),
		)
		.returning({ id: osShareLinks.id });
	return result.length > 0;
}

/**
 * Mint a hash-only viewer session only while its link is live.
 * The INSERT..SELECT predicate makes link validation and session creation one
 * statement, so revocation cannot interleave between them.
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
		preview?: boolean;
	},
): Promise<OsShareSessionRow | undefined> {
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
					preview: sql<boolean>`${params.preview ?? false}`.as("preview"),
				})
				.from(osShareLinks)
				.where(
					and(
						eq(osShareLinks.id, params.linkId),
						isNull(osShareLinks.revokedAt),
						isNull(osShareLinks.disabledAt),
						shareCreatorIsActive(),
						sql`(${osShareLinks.expiresAt} is null or ${osShareLinks.expiresAt} > ${params.now})`,
						sql`${SHARE_ROLE_RANK[params.expectedEffectiveRole]} = ${effectiveShareRoleRankSql()}`,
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
