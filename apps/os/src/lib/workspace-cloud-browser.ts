import type {
	WorkspaceCloudBrowserAction,
	WorkspaceCloudBrowserStatus,
} from "@tedix/api-contract/schemas/workspace-chat-actions";

export type CloudBrowserChat = { workspaceId: string; conversationId: string };

export async function requestWorkspaceCloudBrowser(
	{ workspaceId, conversationId }: CloudBrowserChat,
	command: WorkspaceCloudBrowserAction["command"],
	signal?: AbortSignal,
): Promise<WorkspaceCloudBrowserStatus> {
	const response = await fetch(
		`/workspace/${encodeURIComponent(workspaceId)}/chat`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			cache: "no-store",
			body: JSON.stringify({ type: "cloud_browser", conversationId, command }),
			signal,
		},
	);
	if (!response.headers.get("Content-Type")?.includes("application/json"))
		throw new Error("The cloud browser is temporarily unavailable.");
	return response.json();
}
