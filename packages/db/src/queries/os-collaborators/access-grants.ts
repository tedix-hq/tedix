import { and, eq, inArray, ne, notExists, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DbQueryClient } from "../../query-client";
import { chunkForBoundParams } from "../../utils/batch";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import type {
	OsCollaboratorRole,
	OsWorkspaceGraphScopeParams,
} from "./permission-graph";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
} from "../../schema-pg/tables/workspaces";

type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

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

export function buildOsWorkspaceGrantStatements(
	db: DbQueryClient,
	scope: OsWorkspaceGraphScopeParams,
	edges: readonly OsWorkspaceEdgeInput[],
	now: string,
): BatchItem<"sqlite">[] {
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
	const size = Math.max(people.size, grants.size);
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
	const statements = buildOsWorkspaceGrantStatements(
		db,
		params,
		params.edges,
		params.now,
	);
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
	const updated = await db
		.update(osWorkspaceAccessEdges)
		.set({ role: params.role })
		.where(
			and(
				eq(osWorkspaceAccessEdges.organizationId, params.organizationId),
				eq(osWorkspaceAccessEdges.workspaceId, params.workspaceId),
				eq(osWorkspaceAccessEdges.targetUserId, params.targetUserId),
				eq(osWorkspaceAccessEdges.sharerUserId, params.sharerUserId),
				ne(osWorkspaceAccessEdges.kind, "link"),
			),
		)
		.returning({ edgeKey: osWorkspaceAccessEdges.edgeKey });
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
		...buildOsWorkspaceGrantStatements(
			db,
			params,
			params.keepEdges,
			params.now,
		),
	] as Batch);
	await announceOsWorkspaceChange(db, params.workspaceId, "access");
}

/**
 * Undo access the platform added by itself: delete the target's edges carrying
 * one of `notes`. With no other edge left, the collaborator row goes too, so a
 * later automatic grant is not mistaken for restoring a person's removal.
 */
export async function removeOsWorkspaceAutomaticAccess(
	db: DbQueryClient,
	params: OsWorkspaceGraphScopeParams & {
		targetUserId: string;
		notes: string[];
	},
): Promise<void> {
	const target = and(
		eq(osWorkspaceAccessEdges.organizationId, params.organizationId),
		eq(osWorkspaceAccessEdges.workspaceId, params.workspaceId),
		eq(osWorkspaceAccessEdges.targetUserId, params.targetUserId),
	);
	const removed = await db
		.delete(osWorkspaceAccessEdges)
		// bound-params: the caller names a fixed handful of notes.
		.where(and(target, inArray(osWorkspaceAccessEdges.note, params.notes)))
		.returning({ edgeKey: osWorkspaceAccessEdges.edgeKey });
	if (removed.length === 0) return;
	await db
		.delete(osWorkspaceCollaborators)
		.where(
			and(
				eq(osWorkspaceCollaborators.organizationId, params.organizationId),
				eq(osWorkspaceCollaborators.workspaceId, params.workspaceId),
				eq(osWorkspaceCollaborators.userId, params.targetUserId),
				notExists(
					db
						.select({ edgeKey: osWorkspaceAccessEdges.edgeKey })
						.from(osWorkspaceAccessEdges)
						.where(target),
				),
			),
		);
	await announceOsWorkspaceChange(db, params.workspaceId, "access");
}
