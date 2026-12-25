import type { ConversationWorkCard } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkPersonNeed } from "@tedix/db/queries/work-items/person-needs";

/**
 * A person's request for one update when a linked Work Item finishes or needs
 * them. It lives on the Work link, so removing the chat removes it, and posting
 * the update and clearing the request are one write.
 */
export type WorkFollow = {
	id: string;
	requesterId: string;
	expiresAt: string;
};

/** Finds a change whose signal was lost, and tool approvals, which send none. */
const FOLLOW_RECHECK_MS = 60 * 60_000;
const FOLLOW_RETRY_MS = 60_000;

/** When to read followed Work again without being told it changed. */
export function nextFollowCheck(follow: WorkFollow, now: number) {
	return Math.min(
		Math.max(Date.parse(follow.expiresAt), now + FOLLOW_RETRY_MS),
		now + FOLLOW_RECHECK_MS,
	);
}

function finished(card: ConversationWorkCard) {
	if (card.check === "pass") return "finished, and its Check passed.";
	const unchecked =
		card.check === "fail"
			? "Its last Check failed."
			: "No Check has confirmed the result.";
	if (card.attempt?.outcome === "landed_unverified")
		return `was closed. Its change is on main but is not verified. ${unchecked}`;
	if (card.landed)
		return `finished. Its change is on main and the run reported success. ${unchecked}`;
	return card.attempt?.outcome === "succeeded"
		? `finished. The run reported success. ${unchecked}`
		: `was closed as completed. ${unchecked}`;
}

/**
 * Why a follow ends now, or null while the Work is still going. A landed
 * change, a failed run or an expired lease leaves the Work open, so none of
 * them ends it. The text never repeats a question: others may read this chat.
 */
export function followResult(
	card: ConversationWorkCard,
	need: WorkPersonNeed | null,
	privateChat: boolean,
): { state: "finished" | "cancelled" | "needs_you"; text: string } | null {
	const title = `“${card.title.slice(0, 200)}”`;
	if (card.disposition === "cancelled")
		return { state: "cancelled", text: `${title} was cancelled.` };
	if (card.disposition === "completed")
		return { state: "finished", text: `${title} ${finished(card)}` };
	if (!need) return null;
	const who = privateChat ? "you" : "the person who asked to follow it";
	return {
		state: "needs_you",
		text:
			need === "approval"
				? `${title} is waiting for an approval from ${who}.`
				: `${title} is waiting for an answer from ${who}.`,
	};
}

export function followExpired(card: ConversationWorkCard) {
	return `“${card.title.slice(0, 200)}” is still open, and the time set for following it has ended.${card.status ? ` ${card.status.explanation}` : ""} Ask again to keep following it.`;
}

/** Names no Work: whoever reads this chat may no longer open it. */
export const FOLLOW_ACCESS_LOST =
	"I stopped following a Work Item because this chat can no longer open it.";
