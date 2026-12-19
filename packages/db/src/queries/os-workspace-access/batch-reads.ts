import type { OsCollaboratorRole } from "@tedix/api-contract/schemas/os-collaborators";
import { computeEffectiveRoles } from "@tedix/api-contract/utils/os-collaborator-graph";
import { and, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	osWorkspaceAccessEdges as d1Edges,
	osWorkspaceShareLinks as d1Links,
} from "../../schema/os-collaborators";
import {
	osWorkspaces as d1OsWorkspaces,
	type OsWorkspaceRow,
} from "../../schema/os-workspaces";
import { getMemberAccessByUserId } from "../member-reads";
import { listOsWorkspaceOrganizationMemberRoles } from "../os-collaborators/people";
import { ORG_ROLE, toWorkspacePermissionGraph } from "./graph";
import { readWorkspaceTedi } from "./tedi";

type WorkspaceAccessResult = Pick<
	OsWorkspaceRow,
	"name" | "description" | "updatedAt" | "visibility"
> & { role: OsCollaboratorRole | null };

/** Fresh roles and names for Home, without per-workspace role caches. */
export function readWorkspaceUserAccessMany(
	database: DbQueryClient,
	organizationId: string,
	userId: string,
	workspaceIds: readonly string[],
) {
	return readWorkspaceAccessMany(
		database,
		organizationId,
		userId,
		workspaceIds,
	);
}

/** Filter before list pagination, using the same graph as direct tedi access. */
export async function listWorkspaceTediBuildIds(
	database: DbQueryClient,
	organizationId: string,
	tediId: string,
): Promise<string[]> {
	const access = await readWorkspaceAccessMany(
		database,
		organizationId,
		tediId,
		undefined,
		"tedi",
	);
	return [...access].flatMap(([id, row]) => (row.role === "build" ? [id] : []));
}

export async function listWritableWorkspaceChatDestinations(
	database: DbQueryClient,
	organizationId: string,
	actorId: string,
	actorKind: "user" | "tedi",
) {
	const access = await readWorkspaceAccessMany(
		database,
		organizationId,
		actorId,
		undefined,
		actorKind,
	);
	return [...access].flatMap(([id, workspace]) =>
		workspace.role === "build"
			? [
					{
						id,
						name: workspace.name,
						description: workspace.description,
						updatedAt: workspace.updatedAt,
						visibility: workspace.visibility,
					},
				]
			: [],
	);
}

async function readWorkspaceAccessMany(
	database: DbQueryClient,
	organizationId: string,
	userId: string,
	workspaceIds?: readonly string[],
	actorKind: "user" | "tedi" = "user",
): Promise<Map<string, WorkspaceAccessResult>> {
	const result = new Map<string, WorkspaceAccessResult>();
	if (workspaceIds?.length === 0) return result;
	const tedi =
		actorKind === "tedi"
			? await readWorkspaceTedi(database, organizationId, userId)
			: undefined;
	if (actorKind === "tedi" && (!tedi || tedi.status !== "active"))
		return result;
	const workspaces = coreTable(database, d1OsWorkspaces);
	const edges = coreTable(database, d1Edges);
	const links = coreTable(database, d1Links);
	const [workspaceRows, edgeRows, linkRows] = await database.batch([
		database
			.select()
			.from(workspaces)
			.where(
				and(
					eq(workspaces.organizationId, organizationId),
					workspaceIds
						? anyIds(database, workspaces.id, workspaceIds)
						: undefined,
				),
			),
		database
			.select()
			.from(edges)
			.where(
				and(
					eq(edges.organizationId, organizationId),
					workspaceIds
						? anyIds(database, edges.workspaceId, workspaceIds)
						: undefined,
				),
			),
		database
			.select()
			.from(links)
			.where(
				and(
					eq(links.organizationId, organizationId),
					workspaceIds
						? anyIds(database, links.workspaceId, workspaceIds)
						: undefined,
				),
			),
	]);
	const ownerId = tedi?.scope === "personal" ? tedi.ownerUserId : null;
	const memberId = actorKind === "user" ? userId : ownerId;
	const member = memberId
		? await getMemberAccessByUserId(database, organizationId, memberId)
		: undefined;
	if (actorKind === "user" && member && member.status !== "active")
		return result;
	const candidates = new Set([userId, ...(ownerId ? [ownerId] : [])]);
	for (const edge of edgeRows) {
		candidates.add(edge.targetUserId);
		if (edge.sharerUserId) candidates.add(edge.sharerUserId);
	}
	for (const link of linkRows) candidates.add(link.creatorUserId);
	const members = await listOsWorkspaceOrganizationMemberRoles(database, {
		organizationId,
		userIds: [...candidates],
	});
	const orgRoots = new Map(
		members.flatMap((row) =>
			ORG_ROLE[row.role] ? [[row.userId, ORG_ROLE[row.role]!] as const] : [],
		),
	);
	for (const workspace of workspaceRows) {
		if (workspace.status !== "active") continue;
		const rows = {
			edges: edgeRows.filter((row) => row.workspaceId === workspace.id),
			links: linkRows.filter((row) => row.workspaceId === workspace.id),
		};
		const roots =
			workspace.visibility === "private"
				? new Map(
						workspace.ownerUserId
							? [[workspace.ownerUserId, "build" as const]]
							: [],
					)
				: new Map(orgRoots);

		const graph = toWorkspacePermissionGraph(rows, roots);
		let roles = computeEffectiveRoles(graph);
		if (
			ownerId &&
			(!member || member.status === "active") &&
			!rows.edges.some((edge) => edge.targetUserId === userId)
		) {
			const role = roles.get(ownerId);
			if (role) {
				roots.set(userId, role);
				roles = computeEffectiveRoles(graph);
			}
		}
		result.set(workspace.id, {
			name: workspace.name,
			description: workspace.description,
			updatedAt: workspace.updatedAt,
			visibility: workspace.visibility,
			role: roles.get(userId) ?? null,
		});
	}
	return result;
}
