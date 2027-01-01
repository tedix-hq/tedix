import { and, desc, eq, inArray } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceShareLinks,
	osWorkspaces,
} from "../../schema-pg/tables/workspaces";
import { tedis } from "../../schema-pg/tables/tedis";
import { anyIds } from "../../core-store/pg-sql";
import type {
	OsWorkspaceAccessEdgeRow,
	OsWorkspaceCollaboratorRow,
	OsWorkspaceShareLinkRow,
} from "../../schema/os-collaborators";
import type { OsWorkspaceRow } from "../../schema/os-workspaces";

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
	const [row] = await db
		.select()
		.from(osWorkspaces)
		.where(eq(osWorkspaces.id, params.workspaceId))
		.limit(1);
	return row;
}

export type OsWorkspacePermissionEdgeRow = OsWorkspaceAccessEdgeRow & {
	/** Set when the target is a personal tedi: the person it belongs to. */
	personalTediOwnerUserId?: string | null;
};

export interface OsWorkspacePermissionRows {
	collaborators: OsWorkspaceCollaboratorRow[];
	edges: OsWorkspacePermissionEdgeRow[];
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
	const ownerRows = personalTediOwnerRows(db, params.organizationId, [
		params.workspaceId,
	]);
	if (params.collaborators === false) {
		const [edges, links, owners] = await db.batch([
			edgeRows,
			linkRows,
			ownerRows,
		]);
		return { collaborators: [], edges: withTediOwners(edges, owners), links };
	}
	const [edges, links, owners, collaborators] = await db.batch([
		edgeRows,
		linkRows,
		ownerRows,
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
	return { collaborators, edges: withTediOwners(edges, owners), links };
}

/** The edges and share links of several workspaces, to say who can open each. */
export async function loadOsWorkspaceAudienceRows(
	db: DbQueryClient,
	params: { organizationId: string; workspaceIds: readonly string[] },
): Promise<Pick<OsWorkspacePermissionRows, "edges" | "links">> {
	if (!params.workspaceIds.length) return { edges: [], links: [] };
	const [edges, links, owners] = await db.batch([
		db
			.select()
			.from(osWorkspaceAccessEdges)
			.where(
				and(
					eq(osWorkspaceAccessEdges.organizationId, params.organizationId),
					anyIds(osWorkspaceAccessEdges.workspaceId, params.workspaceIds),
				),
			),
		db
			.select()
			.from(osWorkspaceShareLinks)
			.where(
				and(
					eq(osWorkspaceShareLinks.organizationId, params.organizationId),
					anyIds(osWorkspaceShareLinks.workspaceId, params.workspaceIds),
				),
			),
		personalTediOwnerRows(db, params.organizationId, params.workspaceIds),
	]);
	return { edges: withTediOwners(edges, owners), links };
}

/** The owners of the personal tedis added to these workspaces. */
function personalTediOwnerRows(
	db: DbQueryClient,
	organizationId: string,
	workspaceIds: readonly string[],
) {
	return db
		.select({ id: tedis.id, ownerUserId: tedis.ownerUserId })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, organizationId),
				eq(tedis.scope, "personal"),
				// bound-params: a subquery, not a list of values.
				inArray(
					tedis.id,
					db
						.select({ id: osWorkspaceAccessEdges.targetUserId })
						.from(osWorkspaceAccessEdges)
						.where(
							and(
								eq(osWorkspaceAccessEdges.organizationId, organizationId),
								anyIds(osWorkspaceAccessEdges.workspaceId, workspaceIds),
							),
						),
				),
			),
		);
}

function withTediOwners(
	edges: OsWorkspaceAccessEdgeRow[],
	owners: ReadonlyArray<{ id: string; ownerUserId: string | null }>,
): OsWorkspacePermissionEdgeRow[] {
	const ownerByTedi = new Map(owners.map((row) => [row.id, row.ownerUserId]));
	return edges.map((edge) => ({
		...edge,
		personalTediOwnerUserId: ownerByTedi.get(edge.targetUserId) ?? null,
	}));
}
