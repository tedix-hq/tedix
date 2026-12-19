const WORKSPACE_CHAT_PATH_PREFIX = "/workspace/";
const WORKSPACE_CHAT_PATH_SUFFIX = "/chat";

export function workspaceChatSocketUrl(
	origin: string,
	workspaceId: string,
): string {
	const url = new URL(
		`${WORKSPACE_CHAT_PATH_PREFIX}${encodeURIComponent(workspaceId)}${WORKSPACE_CHAT_PATH_SUFFIX}`,
		origin,
	);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

/** `/workspace/{id}/chat` → the workspace id, or null for any other path. */
export function parseWorkspaceChatPath(pathname: string): string | null {
	if (
		!pathname.startsWith(WORKSPACE_CHAT_PATH_PREFIX) ||
		!pathname.endsWith(WORKSPACE_CHAT_PATH_SUFFIX)
	)
		return null;
	const id = decodeURIComponent(
		pathname.slice(
			WORKSPACE_CHAT_PATH_PREFIX.length,
			-WORKSPACE_CHAT_PATH_SUFFIX.length,
		),
	);
	return id && !id.includes("/") ? id : null;
}
