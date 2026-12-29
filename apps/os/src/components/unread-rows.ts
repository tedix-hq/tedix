import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

const CHAT_LABELS: Record<
	Exclude<WorkspaceUnreadItem["kind"], "file">,
	string
> = {
	message: "New chat message",
	work_mention: "You were mentioned in a task comment",
	file_mention: "You were mentioned in a comment on a file",
	file_comment: "New answer to a comment on a file",
	task_comment: "New task comment",
	task_completed: "Task completed",
	task_cancelled: "Task cancelled",
	agent_reply: "An agent replied in chat",
	agent_stopped: "An agent run stopped before it finished",
	needs_decision: "An agent is waiting for your decision",
};

export function unreadItemLabel(item: WorkspaceUnreadItem): string {
	if (item.kind === "work_mention" && item.title)
		return `Mention in ${sanitizeUntrustedText(item.title)}`;
	if (item.kind === "file_mention" && item.title)
		return `Mention in ${sanitizeUntrustedText(item.title)}`;
	if (item.kind === "file_comment" && item.title)
		return `New answer in ${sanitizeUntrustedText(item.title)}`;
	if (item.workItemId && item.title && item.kind !== "file")
		return `${sanitizeUntrustedText(item.title)} · ${CHAT_LABELS[item.kind]}`;
	if (item.kind !== "file") return CHAT_LABELS[item.kind];
	const title = sanitizeUntrustedText(item.title ?? "A file");
	return `${title} was changed`;
}

export type UnreadRow = {
	/** The newest unread item of the conversation or file. */
	item: WorkspaceUnreadItem;
	/** How many unread items the row stands for. */
	count: number;
};

/**
 * One row per conversation and per file, newest first. Chat items that name
 * no conversation, and file items with no output, stay separate rows.
 */
export function unreadRows(items: readonly WorkspaceUnreadItem[]): UnreadRow[] {
	const rows: UnreadRow[] = [];
	const byKey = new Map<string, UnreadRow>();
	for (const item of items) {
		const key =
			item.kind === "file"
				? item.outputId && `file:${item.outputId}`
				: item.workItemId && item.kind !== "work_mention"
					? `task:${item.workItemId}:${item.kind}`
					: item.conversationId;
		const known = key && byKey.get(key);
		if (known) {
			known.count += 1;
			continue;
		}
		const row = { item, count: 1 };
		if (key) byKey.set(key, row);
		rows.push(row);
	}
	return rows;
}

/** The second line of a row: what kind of thing is new. */
export function unreadRowPreview({ item, count }: UnreadRow): string {
	if (item.kind === "file")
		return `File · changed by ${item.byAgent ? "an agent" : "a teammate"}`;
	if (item.kind === "work_mention") return "Work · Comment";
	if (item.kind === "file_mention" || item.kind === "file_comment")
		return "File · Comment";
	if (item.workItemId) return `Task · ${count} new`;
	return `Chat · ${count} new`;
}

/** Rows that ask something of the person, then the rest, then files agents changed. */
export function orderUnreadItems(items: readonly WorkspaceUnreadItem[]): {
	rows: UnreadRow[];
	agentFiles: WorkspaceUnreadItem[];
} {
	const agentFiles = items.filter((i) => i.kind === "file" && i.byAgent);
	const asks = (i: WorkspaceUnreadItem) =>
		i.kind === "needs_decision" || i.kind === "agent_stopped";
	const rest = items.filter((i) => !(i.kind === "file" && i.byAgent));
	// A decision keeps its own row, even in a conversation with other news.
	const rows = [
		...unreadRows(rest.filter(asks)),
		...unreadRows(rest.filter((i) => !asks(i))),
	];
	return { rows, agentFiles };
}
