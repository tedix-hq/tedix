import {
	unreadItemAsks,
	type WorkspaceUnreadItem,
} from "@tedix/api-contract/schemas/workspace-unread";
import { formatCount, sentenceCase } from "@/lib/format";
import { germanCopy } from "@/shared/os-copy-de";
import { workDatesMoved, workDue } from "@/lib/work-detail";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/** What to call an item whose file, task or chat has no name. */
const UNNAMED: Record<WorkspaceUnreadItem["kind"], [string, string]> = {
	message: ["New chat message", "Neue Chatnachricht"],
	work_mention: [
		"You were mentioned in a task comment",
		"Du wurdest in einem Aufgabenkommentar erwähnt",
	],
	file_mention: [
		"You were mentioned in a comment on a file",
		"Du wurdest in einem Dateikommentar erwähnt",
	],
	file_comment: ["New comment on a file", "Neuer Kommentar zu einer Datei"],
	file_suggestion: [
		"Suggested changes to a file",
		"Änderungsvorschläge zu einer Datei",
	],
	file_suggestion_accepted: [
		"Your suggestion was accepted",
		"Dein Vorschlag wurde angenommen",
	],
	file_suggestion_refused: [
		"Your suggestion was refused",
		"Dein Vorschlag wurde abgelehnt",
	],
	file_thread_resolved: [
		"A comment thread was resolved",
		"Eine Diskussion wurde abgeschlossen",
	],
	task_comment: ["New task comment", "Neuer Aufgabenkommentar"],
	task_failed: ["Task run failed", "Aufgabe fehlgeschlagen"],
	task_completed: ["Task completed", "Aufgabe abgeschlossen"],
	task_cancelled: ["Task cancelled", "Aufgabe abgebrochen"],
	task_assigned: ["You have a new task", "Du hast eine neue Aufgabe"],
	task_sent_back: [
		"Your result was sent back",
		"Dein Ergebnis wurde zurückgeschickt",
	],
	task_changed: ["Your task was changed", "Deine Aufgabe wurde geändert"],
	task_due: ["Your task is due", "Deine Aufgabe ist fällig"],
	task_dates_moved: [
		"The dates of a task were moved",
		"Die Termine einer Aufgabe wurden verschoben",
	],
	agent_reply: [
		"An agent replied in chat",
		"Ein Agent hat im Chat geantwortet",
	],
	scheduled_reminder: ["Scheduled reminder", "Geplante Erinnerung"],
	agent_stopped: [
		"An agent run stopped before it finished",
		"Ein Agentenlauf wurde vorzeitig beendet",
	],
	needs_decision: [
		"An agent is waiting for your decision",
		"Ein Agent wartet auf deine Entscheidung",
	],
	file: ["A file was changed", "Eine Datei wurde geändert"],
	shared: ["Something was shared with you", "Etwas wurde mit dir geteilt"],
	member_joined: ["New team member", "Neues Teammitglied"],
	chat_correction: [
		"Correction to a chat answer",
		"Korrektur zu einer Chatantwort",
	],
	access_given: [
		"You have the access you asked for",
		"Du hast den angeforderten Zugriff erhalten",
	],
	access_declined: [
		"Your request for access was declined",
		"Deine Zugriffsanfrage wurde abgelehnt",
	],
};

/** The first line of a row: the chat, file or task it is about. */
export function unreadItemLabel(item: WorkspaceUnreadItem): string {
	const title = sanitizeUntrustedText(item.title ?? "").trim();
	if (item.kind === "scheduled_reminder" && title)
		return `${germanCopy(...UNNAMED[item.kind])} · ${title}`;
	return title || germanCopy(...UNNAMED[item.kind]);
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
				: item.kind === "file" && !item.readerNotice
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
		(item.byAgent
			? germanCopy("An agent", "Ein Agent")
			: germanCopy("Someone", "Jemand"));
	switch (item.kind) {
		case "chat_correction":
			return germanCopy(
				"Open to see what changed.",
				"Öffne die Korrektur, um die Änderung zu sehen.",
			);
		case "member_joined":
			return germanCopy(
				"Accepted your invitation and joined the team",
				"Hat deine Einladung angenommen und ist dem Team beigetreten",
			);
		case "message":
		case "agent_reply":
			if (count > 1)
				return germanCopy(
					`${count} new messages`,
					`${formatCount(count)} neue Nachrichten`,
				);
			return item.kind === "agent_reply"
				? germanCopy("New answer", "Neue Antwort")
				: germanCopy(
						`${who} wrote a message`,
						`${who} hat eine Nachricht geschrieben`,
					);
		case "scheduled_reminder":
			return germanCopy(
				"Posted by a chat schedule. Open Automations to change it.",
				"Von einem Chat-Zeitplan gesendet. Unter „Automatisierungen“ kannst du ihn ändern.",
			);
		case "agent_stopped":
			return germanCopy(
				"The agent stopped before it finished",
				"Der Agent hat vorzeitig aufgehört",
			);
		case "needs_decision":
			return germanCopy(
				"The agent is waiting for your decision",
				"Der Agent wartet auf deine Entscheidung",
			);
		case "file":
			if (item.readerNotice) {
				const { passage, effectiveDate, removed } = item.readerNotice;
				const text = sanitizeUntrustedText(passage);
				if (removed)
					return germanCopy(
						`Removed · Effective ${effectiveDate}: ${text}`,
						`Entfernt · Gültig ab ${effectiveDate}: ${text}`,
					);
				return germanCopy(
					`Published · Effective ${effectiveDate}: ${text}`,
					`Veröffentlicht · Gültig ab ${effectiveDate}: ${text}`,
				);
			}
			return germanCopy(
				`${who} changed this file`,
				`${who} hat diese Datei geändert`,
			);
		case "shared": {
			const message = item.actorName
				? germanCopy(
						`${who} shared this with you`,
						`${who} hat dies mit dir geteilt`,
					)
				: germanCopy("Shared with you", "Mit dir geteilt");
			return item.note
				? `${message}: ${sanitizeUntrustedText(item.note)}`
				: message;
		}
		case "access_given":
			return germanCopy(...UNNAMED.access_given);
		case "access_declined":
			return germanCopy(
				"Ask the owner directly if you still need it",
				"Frag direkt bei der zuständigen Person nach, wenn du weiterhin Zugriff brauchst",
			);
		case "file_mention":
		case "work_mention":
			return germanCopy(
				`${who} mentioned you in a comment`,
				`${who} hat dich in einem Kommentar erwähnt`,
			);
		case "file_comment":
			return germanCopy(
				`${who} commented on this file`,
				`${who} hat diese Datei kommentiert`,
			);
		case "file_suggestion":
			return germanCopy(
				`${who} suggested changes to this file`,
				`${who} hat Änderungen an dieser Datei vorgeschlagen`,
			);
		case "file_suggestion_accepted":
			return germanCopy(
				`${who} accepted your suggestion`,
				`${who} hat deinen Vorschlag angenommen`,
			);
		case "file_suggestion_refused":
			return germanCopy(
				`${who} refused your suggestion`,
				`${who} hat deinen Vorschlag abgelehnt`,
			);
		case "file_thread_resolved":
			return germanCopy(
				`${who} resolved a comment thread you took part in`,
				`${who} hat eine Diskussion abgeschlossen, an der du beteiligt warst`,
			);
		case "task_comment":
			return count > 1
				? germanCopy(
						`${count} new comments`,
						`${formatCount(count)} neue Kommentare`,
					)
				: germanCopy(`${who} commented`, `${who}: 1 neuer Kommentar`);
		case "task_failed":
			return germanCopy(
				"Tedi couldn’t finish this task",
				"Tedi konnte diese Aufgabe nicht abschließen",
			);
		case "task_completed":
			return germanCopy(
				`${who} completed this task`,
				`${who} hat diese Aufgabe abgeschlossen`,
			);
		case "task_cancelled":
			return germanCopy(
				`${who} cancelled this task`,
				`${who} hat diese Aufgabe abgebrochen`,
			);
		case "task_assigned":
			return germanCopy(
				`${who} gave you this task`,
				`${who} hat dir diese Aufgabe zugewiesen`,
			);
		case "task_sent_back":
			return germanCopy(
				`${who} sent your result back with a remark`,
				`${who} hat dein Ergebnis mit einer Anmerkung zurückgeschickt`,
			);
		case "task_changed":
			return germanCopy(
				`${who} changed what this task asks for`,
				`${who} hat die Anforderungen dieser Aufgabe geändert`,
			);
		case "task_dates_moved": {
			const changes = workDatesMoved(item.dates ?? {});
			return changes.length
				? `${who} ${changes.join(germanCopy(" and ", " und "))}`
				: germanCopy(...UNNAMED.task_dates_moved);
		}
		case "task_due":
			return sentenceCase(workDue(item.dueDate ?? ""));
	}
}

/** Rows that ask something of the person, then the rest, then files agents changed. */
export function orderUnreadItems(items: readonly WorkspaceUnreadItem[]): {
	rows: UnreadRow[];
	agentFiles: WorkspaceUnreadItem[];
} {
	const isAgentFile = (item: WorkspaceUnreadItem) =>
		item.kind === "file" && item.byAgent && !item.readerNotice;
	const agentFiles = items.filter(isAgentFile);
	const rest = items.filter((item) => !isAgentFile(item));
	// A request keeps its own row, even in a conversation with other news.
	const rows = [
		...unreadRows(rest.filter(unreadItemAsks)),
		...unreadRows(rest.filter((i) => !unreadItemAsks(i))),
	];
	return { rows, agentFiles };
}
