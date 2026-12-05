import {
	and,
	asc,
	desc,
	eq,
	isNotNull,
	isNull,
	ne,
	or,
	sql,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { tedis as d1Tedis } from "../schema/tedis";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import {
	type OsWorkspaceAccessEdgeRow,
	type OsWorkspaceCollaboratorRow,
	type OsWorkspaceShareLinkRow,
	osWorkspaceAccessEdges as d1OsWorkspaceAccessEdges,
	osWorkspaceCollaborators as d1OsWorkspaceCollaborators,
	osWorkspaceShareKeys as d1OsWorkspaceShareKeys,
	osWorkspaceShareLinks as d1OsWorkspaceShareLinks,
} from "../schema/os-collaborators";
import {
	type OsWorkspaceRow,
	osWorkspaces as d1OsWorkspaces,
} from "../schema/os-workspaces";
import { announceOsWorkspaceChange } from "./os-workspace-events";
import { batchNonEmpty, chunkForBoundParams } from "../utils/batch";

type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

export type OsCollaboratorRole = "use" | "build";

export interface OsWorkspaceGraphScopeParams {
	organizationId: string;
	workspaceId: string;
}

/**
 * A workspace by id across organizations. Collaborators may belong to another
 * organization, so the caller authorizes through the permission graph of the
 * returned row, never through its own tenant.
 */
export async function getOsWorkspaceForCollaboration(
	db: DbQueryClient,
	params: { workspaceId: string },
): Promise<OsWorkspaceRow | undefined> {
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const [row] = await db
		.select()
		.from(osWorkspaces)
		.where(eq(osWorkspaces.id, params.workspaceId))
		.limit(1);
	return row;
}

export interface OsWorkspacePermissionRows {
	collaborators: OsWorkspaceCollaboratorRow[];
	edges: OsWorkspaceAccessEdgeRow[];
	links: OsWorkspaceShareLinkRow[];
}

/** Every row the permission graph of one workspace is computed from. */
export async function loadOsWorkspacePermissionRows(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		/** False leaves `collaborators` empty; the role graph never reads it. */
		collaborators?: boolean;
	},
): Promise<OsWorkspacePermissionRows> {
	const osWorkspaceAccessEdges = coreTable(db, d1OsWorkspaceAccessEdges);
	const osWorkspaceShareLinks = coreTable(db, d1OsWorkspaceShareLinks);
	const osWorkspaceCollaborators = coreTable(db, d1OsWorkspaceCollaborators);
	const edgeRows = db
		.select()
		.from(osWorkspaceAccessEdges)
		.where(
			and(
				eq(osWorkspaceAccessEdges.organizationId, params.organizationId),
				eq(osWorkspaceAccessEdges.workspaceId, params.workspaceId),
			),
		);
	const linkRows = db
		.select()
		.from(osWorkspaceShareLinks)
		.where(
			and(
				eq(osWorkspaceShareLinks.organizationId, params.organizationId),
				eq(osWorkspaceShareLinks.workspaceId, params.workspaceId),
			),
		)
		.orderBy(desc(osWorkspaceShareLinks.createdAt));
	if (params.collaborators === false) {
		const [edges, links] = await db.batch([edgeRows, linkRows]);
		return { collaborators: [], edges, links };
	}
	const [edges, links, collaborators] = await db.batch([
		edgeRows,
		linkRows,
		db
			.select()
			.from(osWorkspaceCollaborators)
			.where(
				and(
					eq(osWorkspaceCollaborators.organizationId, params.organizationId),
					eq(osWorkspaceCollaborators.workspaceId, params.workspaceId),
				),
			),
	]);
	return { collaborators, edges, links };
}

export interface TedixPersonResult {
	principalKind: "user" | "tedi";
	userId: string;
	email: string;
	name: string | null;
}

/** An existing Tedix person by email, from any organization they belong to. */
export async function findTedixPersonByEmail(
	db: DbQueryClient,
	email: string,
): Promise<TedixPersonResult | undefined> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const [row] = await db
		.select({
			userId: organizationMembers.descopeUserId,
			email: organizationMembers.email,
			name: organizationMembers.name,
		})
		.from(organizationMembers)
		.where(
			and(
				sql`lower(${organizationMembers.email}) = ${email.trim().toLowerCase()}`,
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
			),
		)
		.limit(1);
	return row ? { ...row, principalKind: "user" } : undefined;
}

export async function findWorkspaceTedi(
	db: DbQueryClient,
	params: { organizationId: string; tediId: string },
): Promise<TedixPersonResult | undefined> {
	const tedis = coreTable(db, d1Tedis);
	const [row] = await db
		.select({
			userId: tedis.id,
			name: sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`,
			email: sql<string>`''`,
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, params.organizationId),
				eq(tedis.id, params.tediId),
				eq(tedis.status, "active"),
			),
		)
		.limit(1);
	return row ? { ...row, principalKind: "tedi" } : undefined;
}

export interface TedixPersonMembershipResult {
	organizationId: string;
	/** The person's Tedix user id in that organization. */
	userId: string;
}

/**
 * The organizations a person is an active member of, with their Tedix user
 * id in each. Per-person settings such as registered devices are kept under
 * that pair.
 */
export async function listTedixPersonMemberships(
	db: DbQueryClient,
	descopeUserId: string,
): Promise<TedixPersonMembershipResult[]> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const rows = await db
		.select({
			organizationId: organizationMembers.organizationId,
			userId: organizationMembers.userId,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.descopeUserId, descopeUserId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				isNotNull(organizationMembers.userId),
			),
		)
		.limit(20);
	return rows.flatMap((row) =>
		row.userId
			? [{ organizationId: row.organizationId, userId: row.userId }]
			: [],
	);
}

/** Display names for people, read from any membership they hold. */
export async function listTedixPeople(
	db: DbQueryClient,
	userIds: readonly string[],
): Promise<TedixPersonResult[]> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	if (!userIds.length) return [];
	const rows = await db
		.select({
			principalKind: sql<"user">`'user'`.as("principal_kind"),
			userId: organizationMembers.descopeUserId,
			email: organizationMembers.email,
			name: organizationMembers.name,
		})
		.from(organizationMembers)
		.where(
			anyIds(db, organizationMembers.descopeUserId, [...new Set(userIds)]),
		);
	const seen = new Map<string, TedixPersonResult>();
	for (const row of rows) if (!seen.has(row.userId)) seen.set(row.userId, row);
	return [...seen.values()];
}

/**
 * Active people and tedis in one organization matching a name or email.
 * Always scoped to `organizationId`; `excludeUserId` leaves the caller out.
 */
export async function searchOrganizationPeople(
	db: DbQueryClient,
	params: {
		organizationId: string;
		query: string;
		excludeUserId?: string;
		limit: number;
	},
): Promise<TedixPersonResult[]> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const tedis = coreTable(db, d1Tedis);
	// The typed text is matched as written: % and _ are not wildcards.
	const pattern = `%${params.query
		.trim()
		.toLowerCase()
		.replace(/[\\%_]/g, "\\$&")}%`;
	const humans = await db
		.select({
			userId: organizationMembers.descopeUserId,
			email: organizationMembers.email,
			name: organizationMembers.name,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, params.organizationId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				params.excludeUserId
					? ne(organizationMembers.descopeUserId, params.excludeUserId)
					: undefined,
				or(
					sql`lower(${organizationMembers.name}) like ${pattern} escape '\\'`,
					sql`lower(${organizationMembers.email}) like ${pattern} escape '\\'`,
				),
			),
		)
		.orderBy(asc(organizationMembers.name), asc(organizationMembers.email))
		.limit(params.limit);
	const agents = await db
		.select({
			userId: tedis.id,
			email: sql<string>`''`,
			name: sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`,
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, params.organizationId),
				eq(tedis.status, "active"),
				params.excludeUserId ? ne(tedis.id, params.excludeUserId) : undefined,
				or(
					sql`lower(${tedis.name}) like ${pattern} escape '\\'`,
					sql`lower(${tedis.displayName}) like ${pattern} escape '\\'`,
				),
			),
		)
		.orderBy(asc(tedis.name))
		.limit(params.limit);
	return [
		...humans.map((row) => ({ ...row, principalKind: "user" as const })),
		...agents.map((row) => ({ ...row, principalKind: "tedi" as const })),
	]
		.sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email))
		.slice(0, params.limit);
}

export interface OrganizationMemberRoleResult {
	userId: string;
	role: "owner" | "admin" | "member" | "viewer";
}

/** Active human members of the workspace's organization among `userIds`. */
export async function listOsWorkspaceOrganizationMemberRoles(
	db: DbQueryClient,
	params: { organizationId: string; userIds: readonly string[] },
): Promise<OrganizationMemberRoleResult[]> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	if (!params.userIds.length) return [];
	return db
		.select({
			userId: organizationMembers.descopeUserId,
			role: organizationMembers.role,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, params.organizationId),
				anyIds(db, organizationMembers.descopeUserId, [
					...new Set(params.userIds),
				]),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
			),
		);
}

export interface OsWorkspaceEdgeInput {
	targetUserId: string;
	targetEmail: string | null;
	targetName: string | null;
	targetKind?: "user" | "tedi";
	kind: "user" | "tedi" | "link";
	sharerUserId?: string;
	linkId?: string;
	role?: OsCollaboratorRole;
	note?: string | null;
}

function edgeKey(edge: OsWorkspaceEdgeInput): string {
	return edge.kind !== "link"
		? `user:${edge.sharerUserId}`
		: `link:${edge.linkId}`;
}

function grantStatements(
	db: DbQueryClient,
	scope: OsWorkspaceGraphScopeParams,
	edges: readonly OsWorkspaceEdgeInput[],
	now: string,
): BatchItem<"sqlite">[] {
	const osWorkspaceCollaborators = coreTable(db, d1OsWorkspaceCollaborators);
	const osWorkspaceAccessEdges = coreTable(db, d1OsWorkspaceAccessEdges);
	const people = new Map<
		string,
		typeof osWorkspaceCollaborators.$inferInsert
	>();
	const grants = new Map<string, typeof osWorkspaceAccessEdges.$inferInsert>();
	for (const edge of edges) {
		const previous = people.get(edge.targetUserId);
		people.set(edge.targetUserId, {
			id: previous?.id ?? crypto.randomUUID(),
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			userId: edge.targetUserId,
			principalKind:
				edge.targetKind ?? (edge.kind === "tedi" ? "tedi" : "user"),
			email: edge.targetEmail ?? previous?.email,
			name: edge.targetName ?? previous?.name,
			createdAt: now,
		});
		const key = JSON.stringify([edge.targetUserId, edgeKey(edge)]);
		const previousGrant = grants.get(key);
		grants.set(
			key,
			previousGrant
				? { ...previousGrant, role: edge.kind !== "link" ? edge.role : null }
				: {
						id: crypto.randomUUID(),
						organizationId: scope.organizationId,
						workspaceId: scope.workspaceId,
						targetUserId: edge.targetUserId,
						kind: edge.kind,
						edgeKey: edgeKey(edge),
						sharerUserId: edge.kind !== "link" ? edge.sharerUserId : null,
						linkId: edge.kind === "link" ? edge.linkId : null,
						role: edge.kind !== "link" ? edge.role : null,
						note: edge.note ?? null,
						createdAt: now,
					},
		);
	}
	if (!people.size) return [];
	// Six rows fit even if every column is bound. Pg accepts the complete set.
	const size =
		coreStore(db) === "postgres" ? Math.max(people.size, grants.size) : 6;
	return [
		...chunkForBoundParams([...people.values()], size).map((rows) =>
			db
				.insert(osWorkspaceCollaborators)
				.values(rows)
				.onConflictDoUpdate({
					target: [
						osWorkspaceCollaborators.workspaceId,
						osWorkspaceCollaborators.userId,
					],
					set: {
						principalKind: sql`excluded.principal_kind`,
						email: sql`coalesce(excluded.email, ${osWorkspaceCollaborators.email})`,
						name: sql`coalesce(excluded.name, ${osWorkspaceCollaborators.name})`,
					},
				}),
		),
		...chunkForBoundParams([...grants.values()], size).map((rows) =>
			db
				.insert(osWorkspaceAccessEdges)
				.values(rows)
				.onConflictDoUpdate({
					target: [
						osWorkspaceAccessEdges.workspaceId,
						osWorkspaceAccessEdges.targetUserId,
						osWorkspaceAccessEdges.edgeKey,
					],
					set: { role: sql`excluded.role` },
				}),
		),
	];
}

/** Write grant edges (and their collaborator rows) in one batch. */
export async function grantOsWorkspaceAccess(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		edges: OsWorkspaceEdgeInput[];
		now: string;
	},
): Promise<void> {
	const statements = grantStatements(db, params, params.edges, params.now);
	if (statements.length === 0) return;
	await db.batch(statements as Batch);
	await announceOsWorkspaceChange(db, params.workspaceId, "access");
}

/** Change an existing direct grant without recreating it if it was removed. */
export async function updateOsWorkspaceDirectGrantRole(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		targetUserId: string;
		sharerUserId: string;
		role: OsCollaboratorRole;
	},
): Promise<boolean> {
	const edges = coreTable(db, d1OsWorkspaceAccessEdges);
	const updated = await db
		.update(edges)
		.set({ role: params.role })
		.where(
			and(
				eq(edges.organizationId, params.organizationId),
				eq(edges.workspaceId, params.workspaceId),
				eq(edges.targetUserId, params.targetUserId),
				eq(edges.sharerUserId, params.sharerUserId),
				ne(edges.kind, "link"),
			),
		)
		.returning({ edgeKey: edges.edgeKey });
	if (updated.length === 0) return false;
	await announceOsWorkspaceChange(db, params.workspaceId, "access");
	return true;
}

/**
 * Lazy revocation: sever only the edges that grant the target access, then
 * write any re-rooting edges, all in one batch. `sharerUserId` limits the
 * severance to that sharer's own edge; without it every incoming edge goes.
 * Collaborator rows and the target's outgoing grants are kept.
 */
export async function severOsWorkspaceUserAccess(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		targetUserId: string;
		sharerUserId?: string;
		keepEdges: OsWorkspaceEdgeInput[];
		now: string;
	},
): Promise<void> {
	const osWorkspaceAccessEdges = coreTable(db, d1OsWorkspaceAccessEdges);
	const sever = db
		.delete(osWorkspaceAccessEdges)
		.where(
			and(
				eq(osWorkspaceAccessEdges.organizationId, params.organizationId),
				eq(osWorkspaceAccessEdges.workspaceId, params.workspaceId),
				eq(osWorkspaceAccessEdges.targetUserId, params.targetUserId),
				params.sharerUserId
					? and(
							ne(osWorkspaceAccessEdges.kind, "link"),
							eq(osWorkspaceAccessEdges.sharerUserId, params.sharerUserId),
						)
					: undefined,
			),
		);
	await db.batch([
		sever,
		...grantStatements(db, params, params.keepEdges, params.now),
	] as Batch);
	await announceOsWorkspaceChange(db, params.workspaceId, "access");
}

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
		...grantStatements(db, params, params.keepEdges, params.now),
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

/** Stamp an open so the workspace lists for the collaborator, with cached labels. */
export async function recordOsWorkspaceCollaboratorOpen(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		userId: string;
		title: string;
		ownerName: string | null;
		now: string;
	},
): Promise<void> {
	const osWorkspaceCollaborators = coreTable(db, d1OsWorkspaceCollaborators);
	await db
		.update(osWorkspaceCollaborators)
		.set({
			firstOpenedAt: sql`coalesce(${osWorkspaceCollaborators.firstOpenedAt}, ${params.now})`,
			lastOpenedAt: params.now,
			cachedTitle: params.title,
			cachedOwnerName: params.ownerName,
			dismissedAt: null,
		})
		.where(
			and(
				eq(osWorkspaceCollaborators.organizationId, params.organizationId),
				eq(osWorkspaceCollaborators.workspaceId, params.workspaceId),
				eq(osWorkspaceCollaborators.userId, params.userId),
			),
		);
}

/**
 * Put a workspace on a person's list as soon as it is shared with them by
 * name, before they first open it. Call it only after their access was
 * granted: it stores the workspace's name for them.
 */
export async function recordOsWorkspaceShareNotice(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		userId: string;
		title: string;
		ownerName: string | null;
	},
): Promise<void> {
	const osWorkspaceCollaborators = coreTable(db, d1OsWorkspaceCollaborators);
	await db
		.update(osWorkspaceCollaborators)
		.set({
			cachedTitle: params.title,
			cachedOwnerName: params.ownerName,
			dismissedAt: null,
		})
		.where(
			and(
				eq(osWorkspaceCollaborators.organizationId, params.organizationId),
				eq(osWorkspaceCollaborators.workspaceId, params.workspaceId),
				eq(osWorkspaceCollaborators.userId, params.userId),
			),
		);
}

/**
 * Workspaces shared with a person that they have not dismissed: the ones they
 * opened, and the ones they were told about and have not opened yet (no
 * `firstOpenedAt`), newest first. Access is not rechecked here; the caller
 * rechecks it for entries that were never opened. An opened entry whose
 * access was revoked stays until dismissed, and opening it reports access
 * denied.
 */
export async function listOsSharedWorkspacesForUser(
	db: DbQueryClient,
	params: { userId: string; limit: number },
): Promise<OsWorkspaceCollaboratorRow[]> {
	const osWorkspaceCollaborators = coreTable(db, d1OsWorkspaceCollaborators);
	return db
		.select()
		.from(osWorkspaceCollaborators)
		.where(
			and(
				eq(osWorkspaceCollaborators.userId, params.userId),
				or(
					isNotNull(osWorkspaceCollaborators.firstOpenedAt),
					isNotNull(osWorkspaceCollaborators.cachedTitle),
				),
				isNull(osWorkspaceCollaborators.dismissedAt),
			),
		)
		.orderBy(
			desc(
				sql`coalesce(${osWorkspaceCollaborators.lastOpenedAt}, ${osWorkspaceCollaborators.createdAt})`,
			),
		)
		.limit(params.limit);
}

export async function dismissOsSharedWorkspace(
	db: DbQueryClient,
	params: { workspaceId: string; userId: string; now: string },
): Promise<void> {
	const osWorkspaceCollaborators = coreTable(db, d1OsWorkspaceCollaborators);
	await db
		.update(osWorkspaceCollaborators)
		.set({ dismissedAt: params.now })
		.where(
			and(
				eq(osWorkspaceCollaborators.workspaceId, params.workspaceId),
				eq(osWorkspaceCollaborators.userId, params.userId),
			),
		);
}
