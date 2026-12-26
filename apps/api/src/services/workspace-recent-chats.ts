import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import type {
	WorkspaceChatApproval,
	WorkspaceRecentChat,
} from "@tedix/api-contract/schemas/workspace-unread";
import { readWorkspaceUserAccessMany } from "@tedix/db/queries/os-workspace-access/batch-reads";
import type { DbQueryClient } from "@tedix/db/query-client";

export interface PersonChatsOwner {
	organizationId: string;
	/** The sign-in id the workspace records a person's turns under. */
	userId: string;
}

/** The workspace runtime's per-person chat index (apps/workspace-do person-chats.ts). */
export interface PersonChatsRuntime {
	listPersonChats(
		owner: PersonChatsOwner,
		limit?: number,
	): Promise<
		Array<{
			workspaceId: string;
			conversationId: string;
			title: string | null;
			lastMessageAt: string;
			pinnedAt?: string;
			tediId?: string;
		}>
	>;
	forgetPersonChatWorkspace(
		owner: PersonChatsOwner,
		workspaceId: string,
	): Promise<void>;
}

/**
 * The person's recent workspace chats, newest first. Each workspace is checked
 * the way the workspace checks a chat connection; one the person can no longer
 * open is left out and dropped from their index. A failed check leaves the
 * entries out this time but keeps them.
 */
export async function listRecentWorkspaceChats(
	db: DbQueryClient,
	runtime: PersonChatsRuntime,
	owner: PersonChatsOwner,
	limit: number,
	defer: (work: Promise<unknown>) => void = () => {},
): Promise<WorkspaceRecentChat[]> {
	const entries = await runtime.listPersonChats(
		owner,
		Math.min(200, limit * 2),
	);
	const names = new Map<string, string | null>();
	const workspaceIds = [...new Set(entries.map((entry) => entry.workspaceId))];
	try {
		const access = await readWorkspaceUserAccessMany(
			db,
			owner.organizationId,
			owner.userId,
			workspaceIds,
		);
		for (const workspaceId of workspaceIds) {
			const workspace = access.get(workspaceId);
			if (!operationAllowed(workspace?.role ?? null, "app.chat")) {
				names.set(workspaceId, null);
				defer(
					runtime.forgetPersonChatWorkspace(owner, workspaceId).catch(() => {}),
				);
				continue;
			}
			names.set(workspaceId, workspace?.name ?? null);
		}
	} catch {
		// A failed batch hides all entries without dropping any index rows.
		return [];
	}
	return entries
		.flatMap((entry) => {
			const workspaceName = names.get(entry.workspaceId);
			return workspaceName == null ? [] : [{ ...entry, workspaceName }];
		})
		.slice(0, limit);
}

/** Discover the person's workspaces from the chat index and read current approvals there. */
export async function listWorkspaceChatApprovals(
	db: DbQueryClient,
	runtime: Pick<PersonChatsRuntime, "listPersonChats"> & {
		personChatApprovals(
			scope: { organizationId: string; workspaceId: string },
			userId: string,
		): Promise<WorkspaceChatApproval[]>;
	},
	owner: PersonChatsOwner,
) {
	const limit = 200;
	const index = await runtime.listPersonChats(owner, limit);
	const workspaceIds = [...new Set(index.map((entry) => entry.workspaceId))];
	const access = await readWorkspaceUserAccessMany(
		db,
		owner.organizationId,
		owner.userId,
		workspaceIds,
	);
	const results = await Promise.allSettled(
		workspaceIds.flatMap((workspaceId) => {
			const workspace = access.get(workspaceId);
			if (!workspace || !operationAllowed(workspace.role, "app.chat"))
				return [];
			return [
				runtime
					.personChatApprovals(
						{ organizationId: owner.organizationId, workspaceId },
						owner.userId,
					)
					.then((chats) =>
						chats.map((chat) => ({
							...chat,
							workspaceId,
							workspaceName: workspace.name,
						})),
					),
			];
		}),
	);
	return {
		chats: results
			.flatMap((result) => (result.status === "fulfilled" ? result.value : []))
			.sort((a, b) => b.at.localeCompare(a.at)),
		partial:
			index.length === limit ||
			results.some((result) => result.status === "rejected"),
	};
}
