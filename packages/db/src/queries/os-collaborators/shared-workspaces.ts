import { and, desc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type OsWorkspaceCollaboratorRow,
	osWorkspaceCollaborators as d1OsWorkspaceCollaborators,
} from "../../schema/os-collaborators";
import type { OsWorkspaceGraphScopeParams } from "./permission-graph";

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
