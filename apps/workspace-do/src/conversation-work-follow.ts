import type { ConversationWorkCard } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkPersonNeed } from "@tedix/db/queries/work-items/person-needs";
import { isRunStopHeld } from "@tedix/db/queries/work-items/factory-state";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { isRecord } from "@tedix/api-contract/utils/is-record";

/** Keep evidence on the scoped Check. Never copy runner text into a shared chat. */
export function liveRunUpdate(
	item: WorkItem,
	review: WorkItem | null,
	expired: boolean,
) {
	const surface = item.metadata?.shipAndVerify;
	if (typeof surface !== "string") return;
	const link = `/work/items/${item.id}`;
	if (
		item.disposition === "cancelled" ||
		isRunStopHeld(item) ||
		review?.disposition === "cancelled" ||
		(review && isRunStopHeld(review))
	)
		return `Stopped the ship and verify request. ${link}`;
	const last = item.metadata?.reviewLastVerdict;
	if (item.disposition === "completed") {
		if (
			isRecord(last) &&
			last.verdict === "pass" &&
			isRecord(last.receipt) &&
			last.receipt.surface === surface &&
			typeof last.receipt.sha === "string" &&
			typeof last.checkWorkItemId === "string"
		)
			return `Verified on ${surface} at ${last.receipt.sha}. Evidence: /work/items/${last.checkWorkItemId}. Task: ${link}`;
		return `Closed without an independent live result. Review the closeout at ${link}`;
	}
	if (item.handedInAt && item.reviewPolicy === "approval")
		return `A reviewer must approve the delivery at ${link}`;
	const current = review ?? item;
	const step = `/work/items/${current.id}`;
	const block = current.metadata?.runBlock;
	if (isRecord(block) && block.version === current.version) {
		if (block.kind === "deploy" && !block.liveAt)
			return expired
				? `Ship has not confirmed ${block.commitSha} on ${surface}. Check the serving revision and Ship receipt at ${step}`
				: undefined;
		if (
			block.kind === "capability" &&
			(block.handoff || block.reroute === false)
		)
			return `A runner needs ${block.capability} to continue. Review the missing capability at ${step}`;
	}
	if (review?.dispatchState === "held" && review.metadata?.reviewStep === "fix")
		return `The repair limit was reached. The owner must review the remaining findings and decide whether to resume ${step}`;
	if (
		review?.dispatchState === "held" &&
		review.metadata?.reviewStep === "check"
	)
		return `The independent Check is on hold. Review its last attempt and requeue it when the missing evidence or access is available: ${step}`;
	if (item.dispatchState === "held" && !item.handedInAt)
		return `Dispatch is on hold. Review the runner or repair decision at ${step}`;
	if (expired)
		return `Live verification on ${surface} is still open. Inspect the current run and its prerequisites at ${step}`;
}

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
