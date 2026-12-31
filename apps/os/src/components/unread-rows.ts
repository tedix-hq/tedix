import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import { sentenceCase } from "@/lib/format";
import { workDatesMoved, workDue } from "@/lib/work-detail";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/** What to call an item whose file, task or chat has no name. */
const UNNAMED: Record<WorkspaceUnreadItem["kind"], string> = {
	message: "New chat message",
	work_mention: "You were mentioned in a task comment",
	file_mention: "You were mentioned in a comment on a file",
	file_comment: "New comment on a file",
	file_suggestion: "Suggested changes to a file",
	file_suggestion_accepted: "Your suggestion was accepted",
	file_suggestion_refused: "Your suggestion was refused",
	file_thread_resolved: "A comment thread was resolved",
	task_comment: "New task comment",
	task_failed: "Task run failed",
	task_completed: "Task completed",
	task_cancelled: "Task cancelled",
	task_assigned: "You have a new task",
	task_sent_back: "Your result was sent back",
	task_changed: "Your task was changed",
	task_due: "Your task is due",
	task_dates_moved: "The dates of a task were moved",
	agent_reply: "An agent replied in chat",
	scheduled_reminder: "Scheduled reminder",
	agent_stopped: "An agent run stopped before it finished",
	needs_decision: "An agent is waiting for your decision",
	file: "A file was changed",
	shared: "Something was shared with you",
	member_joined: "New team member",
	access_given: "You have the access you asked for",
	access_declined: "Your request for access was declined",
};

/** The first line of a row: the chat, file or task it is about. */
export function unreadItemLabel(item: WorkspaceUnreadItem): string {
	const title = sanitizeUntrustedText(item.title ?? "").trim();
	if (item.kind === "scheduled_reminder" && title)
		return `Scheduled reminder · ${title}`;
	return title || UNNAMED[item.kind];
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
			item.kind === "scheduled_reminder"
				? `schedule:${item.chatScheduleId}`
				: item.kind === "file"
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

/** The second line of a row: what happened and who did it. */
export function unreadRowPreview({ item, count }: UnreadRow): string {
	const who =
		sanitizeUntrustedText(item.actorName ?? "").trim() ||
		(item.byAgent ? "An agent" : "Someone");
	const more = (what: string) => (count > 1 ? `${count} new ${what}` : null);
	switch (item.kind) {
		case "member_joined":
			return "Accepted your invitation and joined the team";
		case "message":
			return more("messages") ?? `${who} wrote a message`;
		case "agent_reply":
			return more("messages") ?? "New answer";
		case "scheduled_reminder":
			return "Posted by a chat schedule. Open Automations to change it.";
		case "agent_stopped":
			return "The agent stopped before it finished";
		case "needs_decision":
			return "The agent is waiting for your decision";
		case "file":
			return `${who} changed this file`;
		case "shared": {
			const message = item.actorName
				? `${who} shared this with you`
				: "Shared with you";
			return item.note
				? `${message}: ${sanitizeUntrustedText(item.note)}`
				: message;
		}
		case "access_given":
			return "You have the access you asked for";
		case "access_declined":
			return "Ask the owner directly if you still need it";
		case "file_mention":
		case "work_mention":
			return `${who} mentioned you in a comment`;
		case "file_comment":
			return `${who} commented on this file`;
		case "file_suggestion":
			return `${who} suggested changes to this file`;
		case "file_suggestion_accepted":
			return `${who} accepted your suggestion`;
		case "file_suggestion_refused":
			return `${who} refused your suggestion`;
		case "file_thread_resolved":
			return `${who} resolved a comment thread you took part in`;
		case "task_comment":
			return more("comments") ?? `${who} commented`;
		case "task_failed":
			return "Tedi couldn’t finish this task";
		case "task_completed":
			return `${who} completed this task`;
		case "task_cancelled":
			return `${who} cancelled this task`;
		case "task_assigned":
			return `${who} gave you this task`;
		case "task_sent_back":
			return `${who} sent your result back with a remark`;
		case "task_changed":
			return `${who} changed what this task asks for`;
		case "task_dates_moved":
			return `${who} ${workDatesMoved(item.dates ?? {}).join(" and ")}`;
		case "task_due":
			return sentenceCase(workDue(item.dueDate ?? ""));
	}
}

/** Notices that leave the person something to do; the rest only inform. */
const ASKS: ReadonlySet<WorkspaceUnreadItem["kind"]> = new Set([
	"needs_decision",
	"agent_stopped",
	"task_failed",
	"task_assigned",
	"task_sent_back",
	"task_due",
	"work_mention",
	"file_mention",
	"file_suggestion",
] as const);

export function unreadItemAsks(item: WorkspaceUnreadItem): boolean {
	return ASKS.has(item.kind);
}

/** Rows that ask something of the person, then the rest, then files agents changed. */
export function orderUnreadItems(items: readonly WorkspaceUnreadItem[]): {
	rows: UnreadRow[];
	agentFiles: WorkspaceUnreadItem[];
} {
	const agentFiles = items.filter((i) => i.kind === "file" && i.byAgent);
	const rest = items.filter((i) => !(i.kind === "file" && i.byAgent));
	// A request keeps its own row, even in a conversation with other news.
	const rows = [
		...unreadRows(rest.filter(unreadItemAsks)),
		...unreadRows(rest.filter((i) => !unreadItemAsks(i))),
	];
	return { rows, agentFiles };
}
