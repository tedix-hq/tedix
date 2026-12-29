import type { OsCollaboratorRole } from "@tedix/api-contract/schemas/os-collaborators";
import { computeEffectiveRoles } from "@tedix/api-contract/utils/os-collaborator-graph";
import { and, eq } from "drizzle-orm";
import { anyIds } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceShareLinks,
	osWorkspaces,
} from "../../schema-pg/tables/workspaces";
import type { OsWorkspaceRow } from "../../schema/os-workspaces";
import { getMemberAccessByUserId } from "../member-reads";
import { listOsWorkspaceOrganizationMemberRoles } from "../os-collaborators/people";
import { ORG_ROLE, toWorkspacePermissionGraph } from "./graph";
import { readWorkspaceTedi } from "./tedi";
import { osWorkspaceDisplayName } from "../os-workspaces/display-name";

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

/** Which of these private workspaces someone else owns and shared with the person to build in. */
export async function listSharedPrivateWorkspaceIds(
	database: DbQueryClient,
	organizationId: string,
	userId: string,
	workspaces: ReadonlyArray<Pick<OsWorkspaceRow, "id" | "ownerUserId">>,
): Promise<Set<string>> {
	if (workspaces.length === 0) return new Set();
	const ids = workspaces.map((workspace) => workspace.id);
	const [edges, links] = await database.batch([
		database
			.select()
			.from(osWorkspaceAccessEdges)
			.where(
				and(
					eq(osWorkspaceAccessEdges.organizationId, organizationId),
					anyIds(osWorkspaceAccessEdges.workspaceId, ids),
				),
			),
		database
			.select()
			.from(osWorkspaceShareLinks)
			.where(
				and(
					eq(osWorkspaceShareLinks.organizationId, organizationId),
					anyIds(osWorkspaceShareLinks.workspaceId, ids),
				),
			),
	]);
	return new Set(
		workspaces.flatMap(({ id, ownerUserId }) => {
			if (!ownerUserId || ownerUserId === userId) return [];
			const roles = computeEffectiveRoles(
				toWorkspacePermissionGraph(
					{
						edges: edges.filter((row) => row.workspaceId === id),
						links: links.filter((row) => row.workspaceId === id),
					},
					new Map([[ownerUserId, "build"]]),
				),
			);
			return roles.get(userId) === "build" ? [id] : [];
		}),
	);
}

/** Private workspaces other people own and shared with the person to build in. */
export async function listPrivateWorkspaceIdsSharedWith(
	database: DbQueryClient,
	organizationId: string,
	userId: string,
): Promise<string[]> {
	const candidates = await database
		.select({
			id: osWorkspaces.id,
			ownerUserId: osWorkspaces.ownerUserId,
		})
		.from(osWorkspaceCollaborators)
		.innerJoin(
			osWorkspaces,
			and(
				eq(osWorkspaces.organizationId, organizationId),
				eq(osWorkspaces.id, osWorkspaceCollaborators.workspaceId),
				eq(osWorkspaces.visibility, "private"),
			),
		)
		.where(
			and(
				eq(osWorkspaceCollaborators.organizationId, organizationId),
				eq(osWorkspaceCollaborators.userId, userId),
			),
		);
	return [
		...(await listSharedPrivateWorkspaceIds(
			database,
			organizationId,
			userId,
			candidates,
		)),
	];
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
	const [workspaceRows, edgeRows, linkRows] = await database.batch([
		database
			.select()
			.from(osWorkspaces)
			.where(
				and(
					eq(osWorkspaces.organizationId, organizationId),
					workspaceIds ? anyIds(osWorkspaces.id, workspaceIds) : undefined,
				),
			),
		database
			.select()
			.from(osWorkspaceAccessEdges)
			.where(
				and(
					eq(osWorkspaceAccessEdges.organizationId, organizationId),
					workspaceIds
						? anyIds(osWorkspaceAccessEdges.workspaceId, workspaceIds)
						: undefined,
				),
			),
		database
			.select()
			.from(osWorkspaceShareLinks)
			.where(
				and(
					eq(osWorkspaceShareLinks.organizationId, organizationId),
					workspaceIds
						? anyIds(osWorkspaceShareLinks.workspaceId, workspaceIds)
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
			name: osWorkspaceDisplayName(workspace.name),
			description: workspace.description,
			updatedAt: workspace.updatedAt,
			visibility: workspace.visibility,
			role: roles.get(userId) ?? null,
		});
	}
	return result;
}
