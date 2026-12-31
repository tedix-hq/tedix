import {
	unreadItemAsks,
	WorkspaceUnreadKindSchema,
} from "@tedix/api-contract/schemas/workspace-unread";

/** The kinds of routine update, as a person counts them. */
const KIND_WORDS: Record<string, [one: string, many: string]> = {
	file: ["file", "files"],
	agent_reply: ["reply", "replies"],
	message: ["message", "messages"],
	scheduled_reminder: ["reminder", "reminders"],
	task_comment: ["comment", "comments"],
	file_comment: ["comment", "comments"],
	file_suggestion_accepted: ["suggestion answer", "suggestion answers"],
	file_suggestion_refused: ["suggestion answer", "suggestion answers"],
	file_thread_resolved: ["resolved thread", "resolved threads"],
	task_completed: ["task update", "task updates"],
	task_cancelled: ["task update", "task updates"],
	task_dates_moved: ["task update", "task updates"],
	shared: ["share", "shares"],
	access_given: ["access answer", "access answers"],
	access_declined: ["access answer", "access answers"],
	member_joined: ["new member", "new members"],
};

const STAYS = "Requests and mentions stay.";

/**
 * What a call to clear Inbox updates will do, counted from the updates it
 * names. Requests that wait for the person are never cleared, so they are not
 * counted.
 */
function clearUpdatesLabel(input: unknown): string | undefined {
	const updates = (input as { updates?: unknown } | null | undefined)?.updates;
	if (!Array.isArray(updates)) return undefined;
	const counts = new Map<string, { n: number; many: string }>();
	let total = 0;
	for (const update of updates) {
		const parsed = WorkspaceUnreadKindSchema.safeParse(
			(update as { kind?: unknown } | null)?.kind,
		);
		if (!parsed.success || unreadItemAsks({ kind: parsed.data })) continue;
		total += 1;
		const [one, many] = KIND_WORDS[parsed.data] ?? ["update", "updates"];
		counts.set(one, { n: (counts.get(one)?.n ?? 0) + 1, many });
	}
	if (total === 0) return `Clear no routine updates. ${STAYS}`;
	const parts = [...counts].map(
		([one, { n, many }]) => `${n} ${n === 1 ? one : many}`,
	);
	return `Clear ${total} routine ${total === 1 ? "update" : "updates"} (${parts.join(", ")}). ${STAYS}`;
}

const COMES_THROUGH = "Mentions and review requests still come through.";

/** What a change to Inbox update settings will turn on or off. */
function newsChoiceLabel(input: unknown): string | undefined {
	const call = input as {
		target?: { type?: unknown; kind?: unknown };
		choice?: unknown;
	} | null;
	const type = call?.target?.type;
	const choice = call?.choice;
	if (
		(choice !== "mute" && choice !== "follow" && choice !== "default") ||
		(type !== "task" && type !== "file" && type !== "inbox_kind")
	)
		return undefined;
	if (type === "inbox_kind") {
		if (call?.target?.kind !== "task_comment") return undefined;
		return choice === "mute"
			? `Mute routine comments on every task you follow. ${COMES_THROUGH}`
			: choice === "follow"
				? "Get routine comments on every task you follow."
				: "Get routine comments on tasks you follow again.";
	}
	const thing = type === "task" ? "one task" : "one file";
	switch (choice) {
		case "mute":
			return `Mute Inbox updates for ${thing}. ${
				type === "task"
					? COMES_THROUGH
					: "Other files and chats are not affected."
			}`;
		case "follow":
			return `Always show Inbox updates for ${thing}.`;
		case "default":
			return `Use your usual Inbox setting for ${thing}.`;
	}
}

/** The plain-words card title for an Inbox change in chat. */
export function inboxChangeLabel(
	method: string,
	input: unknown,
): string | undefined {
	if (method === "markInboxUpdatesRead") return clearUpdatesLabel(input);
	if (method === "setResourceNews") return newsChoiceLabel(input);
}
