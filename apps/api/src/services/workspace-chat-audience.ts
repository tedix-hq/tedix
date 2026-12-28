import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";

/**
 * The linked chats' workspaces that only this person can open, when the
 * destination workspace can be opened by others. Empty when the destination is
 * theirs alone. An unreadable source counts as private.
 */
export async function privateChatSources(
	db: DbQueryClient,
	owner: { organizationId: string; userId: string },
	destinationId: string,
	sourceIds: readonly string[],
): Promise<string[]> {
	const onlyTheirs = async (workspaceId: string) => {
		const scope = { organizationId: owner.organizationId, workspaceId };
		const [workspace, permissions] = await Promise.all([
			getOsWorkspace(db, scope),
			loadOsWorkspacePermissionRows(db, { ...scope, collaborators: false }),
		]);
		return (
			workspace?.status === "active" &&
			workspaceOnlyOpenableBy({
				userId: owner.userId,
				workspace,
				edges: permissions.edges,
				links: permissions.links,
			})
		);
	};
	if (await onlyTheirs(destinationId)) return [];
	const others = [...new Set(sourceIds)].filter((id) => id !== destinationId);
	const answers = await Promise.all(
		others.map((id) => onlyTheirs(id).catch(() => true)),
	);
	return others.filter((_, index) => answers[index]);
}
