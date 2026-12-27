/**
 * The name people read. Workspace names are unique per organization, so a
 * member's private Chats workspace is stored as "Chats · 91442466" when another
 * one already holds "Chats". Show it as "Chats"; the stored name keeps the ID.
 */
export function osWorkspaceDisplayName(name: string): string {
	return /^Chats · [0-9a-f]{8}$/.test(name) ? "Chats" : name;
}
