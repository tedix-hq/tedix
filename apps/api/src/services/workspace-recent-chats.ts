import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import type {
	WorkspaceChatApproval,
	WorkspaceRecentChat,
} from "@tedix/api-contract/schemas/workspace-unread";
import { readWorkspaceUserAccessMany } from "@tedix/db/queries/os-workspace-access/batch-reads";
import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	PersonChatsOwner,
	PersonChatsRuntime,
	WorkspaceRuntimeRpc,
} from "@tedix/db/queries/durable-sqlite/workspace-runtime-rpc";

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

/**
 * The person's chats older than `before`. The index keeps only each
 * workspace's newest, so these are read from the workspaces themselves, after
 * the same access check. A workspace that cannot answer fails the page, so the
 * caller asks again instead of skipping its chats.
 */
export async function listOlderWorkspaceChats(
	db: DbQueryClient,
	runtime: PersonChatsRuntime,
	owner: PersonChatsOwner,
	page: {
		before: { at: string; id: string };
		limit: number;
		exceptWorkspaceId?: string;
	},
): Promise<{ chats: WorkspaceRecentChat[]; more: boolean }> {
	const workspaceIds = (await runtime.listPersonChatWorkspaces(owner)).filter(
		(id) => id !== page.exceptWorkspaceId,
	);
	const access = await readWorkspaceUserAccessMany(
		db,
		owner.organizationId,
		owner.userId,
		workspaceIds,
	);
	const found = await Promise.all(
		workspaceIds.map(async (workspaceId) => {
			const workspace = access.get(workspaceId);
			if (!workspace || !operationAllowed(workspace.role, "app.chat"))
				return [];
			const chats = await runtime.listPersonChatsBefore(
				{ organizationId: owner.organizationId, workspaceId },
				owner.userId,
				page.before,
				page.limit + 1,
			);
			return chats.map((chat) => ({
				...chat,
				workspaceId,
				workspaceName: workspace.name,
			}));
		}),
	);
	const chats = found
		.flat()
		.sort(
			(a, b) =>
				b.lastMessageAt.localeCompare(a.lastMessageAt) ||
				b.conversationId.localeCompare(a.conversationId),
		);
	return {
		chats: chats.slice(0, page.limit),
		more: chats.length > page.limit,
	};
}

/**
 * Whether the person has a chat in a workspace they can still open, archived
 * or not. The index lists no archived chats, so when it has none the
 * workspaces themselves are asked.
 */
export async function hasWorkspaceChats(
	db: DbQueryClient,
	runtime: PersonChatsRuntime,
	owner: PersonChatsOwner,
	defer?: (work: Promise<unknown>) => void,
): Promise<boolean> {
	const recent = await listRecentWorkspaceChats(db, runtime, owner, 50, defer);
	if (recent.length) return true;
	const workspaceIds = await runtime.listPersonChatWorkspaces(owner, true);
	const access = await readWorkspaceUserAccessMany(
		db,
		owner.organizationId,
		owner.userId,
		workspaceIds,
	);
	const results = await Promise.allSettled(
		workspaceIds
			.filter((id) =>
				operationAllowed(access.get(id)?.role ?? null, "app.chat"),
			)
			.map((workspaceId) =>
				runtime.hasPersonChat(
					{ organizationId: owner.organizationId, workspaceId },
					owner.userId,
				),
			),
	);
	if (results.some((result) => result.status === "fulfilled" && result.value))
		return true;
	// A workspace that did not answer may hold the only chat; do not say "none".
	const failed = results.find((result) => result.status === "rejected");
	if (failed) throw failed.reason;
	return false;
}

/** Discover the person's workspaces from the chat index and read current approvals there. */
export async function listWorkspaceChatApprovals(
	db: DbQueryClient,
	runtime: Pick<
		WorkspaceRuntimeRpc,
		"listPersonChatWorkspaces" | "personChatApprovals"
	>,
	owner: PersonChatsOwner,
) {
	// A pending approval can outlive every recent chat in its workspace.
	const workspaceIds = await runtime.listPersonChatWorkspaces(owner);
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
		partial: results.some((result) => result.status === "rejected"),
	};
}
