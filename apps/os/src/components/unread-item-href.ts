import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";

/** Where an unread row opens: the conversation it happened in, or the file. */
export function unreadItemHref(
	workspaceId: string,
	item: WorkspaceUnreadItem,
): string {
	if (item.path) return item.path;
	if (item.kind === "access_declined") return "/inbox";
	if (item.workItemId) {
		const search = new URLSearchParams();
		if (item.kind === "task_comment" || item.kind === "work_mention") {
			search.set("tab", "activity");
			search.set("comment", item.id);
		}
		if (item.kind === "task_failed") search.set("tab", "activity");
		if (item.kind !== "work_mention") search.set("news", item.id);
		return `/work/items/${encodeURIComponent(item.workItemId)}?${search}`;
	}
	const search = new URLSearchParams();
	if (item.outputId) {
		search.set("workpiece", `output:${item.outputId}`);
		search.set("pane", "workpiece");
		if (item.kind !== "file")
			search.set("passage", item.passage ?? `comment:${item.id}`);
	} else {
		if (item.conversationId) search.set("conversation", item.conversationId);
		if (item.kind === "scheduled_reminder") search.set("chatDetails", "true");
		search.set("pane", "chat");
	}
	return `/workspace/${workspaceId}?${search}`;
}
