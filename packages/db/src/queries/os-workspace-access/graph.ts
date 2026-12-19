import type { OsCollaboratorRole } from "@tedix/api-contract/schemas/os-collaborators";
import type {
	GraphEdge,
	PermissionGraph,
} from "@tedix/api-contract/utils/os-collaborator-graph";
import type { OsWorkspacePermissionRows } from "../os-collaborators/permission-graph";

export const ORG_ROLE: Record<string, OsCollaboratorRole> = {
	owner: "build",
	admin: "build",
	member: "build",
	viewer: "use",
};

export function toWorkspacePermissionGraph(
	rows: Pick<OsWorkspacePermissionRows, "edges" | "links">,
	roots: PermissionGraph["roots"],
): PermissionGraph {
	return {
		roots,
		edges: rows.edges.flatMap((edge): GraphEdge[] => {
			if (edge.kind !== "link" && edge.sharerUserId && edge.role)
				return [
					{
						kind: edge.kind,
						targetId: edge.targetUserId,
						sharerId: edge.sharerUserId,
						role: edge.role,
					},
				];
			if (edge.kind === "link" && edge.linkId)
				return [
					{ kind: "link", targetId: edge.targetUserId, linkId: edge.linkId },
				];
			return [];
		}),
		links: rows.links.map((link) => ({
			id: link.id,
			creatorId: link.creatorUserId,
			role: link.role,
			revoked: link.revokedAt !== null,
		})),
	};
}
