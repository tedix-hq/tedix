import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";

/** Where an unread row opens: the conversation it happened in, or the file. */
export function unreadItemHref(
	workspaceId: string,
	item: WorkspaceUnreadItem,
): string {
	if (item.kind === "work_mention" && item.workItemId) {
		const search = new URLSearchParams({ tab: "activity", comment: item.id });
		return `/work/items/${encodeURIComponent(item.workItemId)}?${search}`;
	}
	const search = new URLSearchParams();
	if (item.kind === "file" && item.outputId) {
		search.set("workpiece", `output:${item.outputId}`);
		search.set("pane", "workpiece");
	} else {
		if (item.conversationId) search.set("conversation", item.conversationId);
		search.set("pane", "chat");
	}
	return `/workspace/${workspaceId}?${search}`;
}
