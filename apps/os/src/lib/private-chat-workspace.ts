import { osApi } from "./api";

let privateWorkspace: Promise<string> | null = null;

async function openPrivateWorkspace(): Promise<string> {
	const { workspace } = await osApi.osWorkspaces.workspaces.personal({
		create: true,
		defaultChats: true,
	});
	if (workspace?.visibility !== "private" || !workspace.ownerUserId)
		throw new Error("A private Chats workspace is required.");
	return workspace.id;
}

/** The workspace a person's own new chats go to; made on first use. */
export function privateChatWorkspaceId(): Promise<string> {
	privateWorkspace ??= openPrivateWorkspace().catch((error: unknown) => {
		privateWorkspace = null;
		throw error;
	});
	return privateWorkspace;
}
