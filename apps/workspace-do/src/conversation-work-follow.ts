import type {
	ConversationWorkCard,
	WorkNotice,
	WorkNoticeLink,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkPersonNeed } from "@tedix/db/queries/work-items/person-needs";
import { isRunStopHeld } from "@tedix/db/queries/work-items/factory-state";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { SURFACE_NAME } from "@tedix/api-contract/utils/finished-work-reply";
import { isRecord } from "@tedix/api-contract/utils/is-record";

const quoted = (title: string) => `“${title.slice(0, 200)}”`;

function workLink(label: string, workItemId: string): WorkNoticeLink {
	return { label, href: `/work/items/${workItemId}` };
}

/** Keep evidence on the scoped Check. Never copy runner text into a shared chat. */
export function liveRunUpdate(
	item: WorkItem,
	review: WorkItem | null,
	expired: boolean,
): WorkNotice | undefined {
	const surface = item.metadata?.shipAndVerify;
	if (typeof surface !== "string") return;
	const title = quoted(item.title);
	const place = SURFACE_NAME[surface] ?? surface;
	if (
		item.disposition === "cancelled" ||
		isRunStopHeld(item) ||
		review?.disposition === "cancelled" ||
		(review && isRunStopHeld(review))
	)
		return {
			text: `Stopped ${title} before it was confirmed live. You can ask here to start it again.`,
		};
	const last = item.metadata?.reviewLastVerdict;
	if (item.disposition === "completed") {
		if (
			isRecord(last) &&
			last.verdict === "pass" &&
			isRecord(last.receipt) &&
			last.receipt.surface === surface &&
			typeof last.receipt.sha === "string" &&
			typeof last.checkWorkItemId === "string"
		) {
			const expected = item.acceptanceContract?.doneLooksLike
				?.replace(/\s+/g, " ")
				.trim()
				.slice(0, 400);
			return {
				text: `${title} is live in ${place}, and you can use it now. An independent Check tried it there and it passed${expected ? `: “${expected}”` : "."}`,
				links: [workLink("View evidence", last.checkWorkItemId)],
				details: [`Release on ${surface}: ${last.receipt.sha}`],
			};
		}
		return {
			text: `${title} was closed, but no independent Check confirmed that it works in ${place}. Look at how it was closed before you rely on it.`,
		};
	}
	if (item.handedInAt && item.reviewPolicy === "approval")
		return {
			text: `${title} is ready and waits for a reviewer to approve it on the Work Item.`,
		};
	const current = review ?? item;
	const step = review ? [workLink("Open Check", review.id)] : undefined;
	const block = current.metadata?.runBlock;
	if (isRecord(block) && block.version === current.version) {
		if (block.kind === "deploy" && !block.liveAt)
			return expired
				? {
						text: `${title} is on main, but Tedix could not confirm that it is live in ${place}. It may not work there yet.`,
						links: step,
						details: [`Commit waiting for release: ${block.commitSha}`],
					}
				: undefined;
		if (
			block.kind === "capability" &&
			(block.handoff || block.reroute === false)
		)
			return {
				text: `${title} cannot continue until a runner has the access it is missing.`,
				links: step,
				details: [`Missing access: ${block.capability}`],
			};
	}
	if (review?.dispatchState === "held" && review.metadata?.reviewStep === "fix")
		return {
			text: `${title} still has problems after the allowed number of repairs. Its owner must decide whether to try again.`,
			links: [workLink("Open repair", review.id)],
		};
	if (
		review?.dispatchState === "held" &&
		review.metadata?.reviewStep === "check"
	)
		return {
			text: `The independent Check of ${title} is on hold. It can run again once the evidence or access it is missing is available.`,
			links: step,
		};
	if (item.dispatchState === "held" && !item.handedInAt)
		return {
			text: `${title} is on hold. Its owner must decide how it continues.`,
		};
	if (expired)
		return {
			text: `${title} has not been confirmed live in ${place} in the time set for it. The Work Item shows what it is waiting for.`,
			links: step,
		};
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
	if (card.check === "pass")
		return "is finished, and an independent Check confirmed the result.";
	const unchecked =
		card.check === "fail"
			? "Its last Check failed, so review it before you rely on it."
			: "No Check has confirmed the result.";
	if (card.attempt?.outcome === "landed_unverified")
		return `was closed. Its change is on main but is not verified. ${unchecked}`;
	if (card.landed)
		return `is finished. Its change is on main and the run reported success. ${unchecked}`;
	return card.attempt?.outcome === "succeeded"
		? `is finished. The run reported success. ${unchecked}`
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
	checkWorkItemId?: string | null,
): (WorkNotice & { state: "finished" | "cancelled" | "needs_you" }) | null {
	const title = quoted(card.title);
	if (card.disposition === "cancelled")
		return { state: "cancelled", text: `${title} was cancelled.` };
	if (card.disposition === "completed")
		return {
			state: "finished",
			text: `${title} ${finished(card)}`,
			...(checkWorkItemId && (card.check === "pass" || card.check === "fail")
				? { links: [workLink("View evidence", checkWorkItemId)] }
				: {}),
		};
	if (!need) return null;
	const who = privateChat ? "you" : "the person who asked to follow it";
	const approval = need.kind === "approval";
	return {
		state: "needs_you",
		text: `${title} is waiting for an ${approval ? "approval" : "answer"} from ${who}.`,
		links: [
			{ label: approval ? "Open approval" : "Open question", href: need.href },
		],
	};
}

/** The last notice a follow posted, kept to see when it is no longer true. */
export type PostedNotice = WorkNotice & {
	turnId: string;
	/** Whose request it named. Unknown for an older notice in a shared chat. */
	requesterId?: string;
	/** It said the time set had ended, which only the end of the Work changes. */
	expired?: boolean;
	/** Saved in the wording from before notices had links; chat rewords it. */
	oldWords?: boolean;
	/** Until when to look again without being told the Work changed. */
	recheckUntil?: string;
};

/**
 * What a posted notice would say now, or undefined while it is still true.
 * `now` lists everything a notice could say about the Work at this moment, the
 * most important first: a request that is still open is never replaced by
 * other news.
 */
export function noticeNow(
	posted: PostedNotice,
	now: readonly WorkNotice[],
	card: ConversationWorkCard,
): ConversationWorkCard["notice"] {
	const ended =
		card.disposition === "completed" || card.disposition === "cancelled";
	const stillTrue = now.some(
		({ text, links }) =>
			text === posted.text &&
			// Older notices kept no links.
			(!posted.links || JSON.stringify(links) === JSON.stringify(posted.links)),
	);
	if (stillTrue || (!ended && !posted.requesterId)) return;
	const { turnId } = posted;
	const [first] = now;
	// The same hold in other words is not news.
	if (first && posted.oldWords && !ended) return;
	if (first)
		return {
			turnId,
			text: first.text,
			...(first.links ? { links: first.links } : {}),
			...(first.details ? { details: first.details } : {}),
		};
	if (posted.expired) return;
	return {
		turnId,
		text: `${quoted(card.title)} is still open.${card.status ? ` ${card.status.explanation}` : ""}`,
	};
}

/** When to look again at a notice that is still true; answers may send no signal. */
export function nextNoticeCheck(
	posted: PostedNotice | null | undefined,
	card: ConversationWorkCard,
	now: number,
) {
	return posted?.recheckUntil &&
		Date.parse(posted.recheckUntil) > now &&
		!card.notice &&
		card.disposition !== "completed" &&
		card.disposition !== "cancelled"
		? now + FOLLOW_RECHECK_MS
		: Infinity;
}

export function followExpired(card: ConversationWorkCard) {
	return `${quoted(card.title)} is still open, and the time set for following it has ended.${card.status ? ` ${card.status.explanation}` : ""} Ask again to keep following it.`;
}

/** Names no Work: whoever reads this chat may no longer open it. */
export const FOLLOW_ACCESS_LOST =
	"I stopped following a Work Item because this chat can no longer open it.";
