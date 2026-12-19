import type { OsWorkspaceVisibility } from "@tedix/api-contract/schemas/os-workspaces";
import {
	WorkspaceChatDestinationsInputSchema,
	type WorkspaceChatDestinationsResult,
} from "@tedix/api-contract/schemas/workspace-chat-destinations";
import { coreDb } from "@tedix/db/core-store/scope";
import { listWritableWorkspaceChatDestinations } from "@tedix/db/queries/os-workspace-access/batch-reads";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/** What a private chat becomes visible to when it moves into a shared workspace. */
export function chatMoveVisibility(
	source: OsWorkspaceVisibility,
	target: OsWorkspaceVisibility,
) {
	return source === "private" && target === "org"
		? "Members of the destination workspace will be able to see this chat, its history and its outputs."
		: null;
}

/**
 * The workspaces a person could move their chat to: the ones they may write
 * in, without the one the chat is in. Called only by the dedicated
 * WorkerEntrypoint. The store asserts who sent the turn; the person's access
 * is read live here on every call, the same way the move itself checks it.
 */
export async function listWorkspaceChatDestinations(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceChatDestinationsResult> {
	const parsed = WorkspaceChatDestinationsInputSchema.safeParse(input);
	if (!parsed.success)
		return {
			status: "refused",
			message: "The destinations request is invalid.",
		};
	const { organizationId, workspaceId, userId } = parsed.data;
	try {
		const writable = await listWritableWorkspaceChatDestinations(
			coreDb(env),
			organizationId,
			userId,
			"user",
		);
		const source = writable.find(({ id }) => id === workspaceId);
		if (!source)
			return {
				status: "refused",
				message: "You need write access to this workspace to move its chats.",
			};
		return {
			status: "destinations",
			items: writable
				.filter(({ id }) => id !== workspaceId)
				.map(({ id, name, description, updatedAt, visibility }) => ({
					id,
					name,
					description,
					updatedAt,
					visibilityNotice: chatMoveVisibility(source.visibility, visibility),
				}))
				.sort(
					(a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
				),
		};
	} catch (error) {
		console.error({
			event: "workspace_chat_destinations.failed",
			organizationId,
			exception: safeExceptionTopology(error),
		});
		return {
			status: "refused",
			message: "Workspaces could not be listed. Try again.",
		};
	}
}
