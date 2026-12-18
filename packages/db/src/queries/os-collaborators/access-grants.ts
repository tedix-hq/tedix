import { and, eq, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	osWorkspaceAccessEdges as d1OsWorkspaceAccessEdges,
	osWorkspaceCollaborators as d1OsWorkspaceCollaborators,
} from "../../schema/os-collaborators";
import { chunkForBoundParams } from "../../utils/batch";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import type {
	OsCollaboratorRole,
	OsWorkspaceGraphScopeParams,
} from "./permission-graph";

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
		...buildOsWorkspaceGrantStatements(
			db,
			params,
			params.keepEdges,
			params.now,
		),
	] as Batch);
	await announceOsWorkspaceChange(db, params.workspaceId, "access");
}
