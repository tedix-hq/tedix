import { and, desc, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type OsWorkspaceAccessEdgeRow,
	type OsWorkspaceCollaboratorRow,
	type OsWorkspaceShareLinkRow,
	osWorkspaceAccessEdges as d1OsWorkspaceAccessEdges,
	osWorkspaceCollaborators as d1OsWorkspaceCollaborators,
	osWorkspaceShareLinks as d1OsWorkspaceShareLinks,
} from "../../schema/os-collaborators";
import {
	type OsWorkspaceRow,
	osWorkspaces as d1OsWorkspaces,
} from "../../schema/os-workspaces";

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
