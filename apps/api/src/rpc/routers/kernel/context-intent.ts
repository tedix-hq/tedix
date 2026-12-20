import type { listWorkItems } from "@tedix/db/queries/work-items/work-item-lists";
import type { KernelContext } from "./context-types";

export const WORK_ITEMS_LIMIT = 40;
// Terminal states are excluded so Home only sees live work.
const ACTIVE_WORK_ITEM_STATUSES = new Set(["proposed", "accepted"]);
const CONVERSATION_LIST_REQUEST_RE =
	/\b(?:conversations|chats|threads|chat history|my (?:conversation|chat|thread))\b/i;

export function kernelContextWorkItems(
	rows: Awaited<ReturnType<typeof listWorkItems>>,
): KernelContext["workItems"] {
	return rows
		.filter((item) => ACTIVE_WORK_ITEM_STATUSES.has(item.disposition))
		.slice(0, WORK_ITEMS_LIMIT)
		.map((item) => ({
			id: item.id,
			title: item.title,
			status: item.disposition,
			updatedAt: item.updatedAt,
		}));
}

/** Whether this message asks about the operator's conversations as a set. */
export function asksAboutConversations(message: string | undefined): boolean {
	return Boolean(message && CONVERSATION_LIST_REQUEST_RE.test(message));
}

/**
 * Chooses which of the person's own records Home reads before answering
 * (saved day, calendar, recent people, conversations, open requests). It
 * never changes the route, the tedi list or the reply.
 */
export function asksPersonalRecall(
	message: string | undefined,
	memberName?: string | null,
): boolean {
	if (
		!message ||
		!/\b(commit(?:ments?|ted|s)?|promis(?:e|ed|es)|meet(?:ings?)?|met|people|follow[ -]?ups?|priorities|schedule|calendar|week|days?)\b/i.test(
			message,
		)
	)
		return false;
	return (
		/\b(I|my|me|mine)\b/i.test(message) ||
		Boolean(
			memberName &&
			memberName.trim().length >= 2 &&
			message.toLowerCase().includes(memberName.trim().toLowerCase()),
		)
	);
}
