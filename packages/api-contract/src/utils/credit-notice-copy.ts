/**
 * What an organization admin reads when its monthly credits reach 80% or
 * 100%: the same words on the Deck card and in the email.
 */

import type { CreditNoticeThreshold } from "./credit-pricing";

/** Settings › Billing › Usage in Tedix OS. */
export const CREDIT_NOTICE_PATH = "/admin/billing";
export const CREDIT_NOTICE_LINK_LABEL = "Settings › Billing › Usage";

export interface CreditNoticeCopy {
	/** One line, led by the percentage. */
	subject: string;
	/** The 2–3 sentence story, without the link. */
	story: string;
}

/** The organization's copy also says how to continue and what waiting costs. */
export interface OrganizationCreditNoticeCopy extends CreditNoticeCopy {
	/** What an owner can do, as the end of a sentence: "buy a credit pack". */
	nextStep: string;
	costOfWaiting: string;
}

/**
 * Only a paid plan with included credits gets them back when the month resets.
 * Trial credits are given once, and a trial cannot turn on pay-as-you-go.
 */
export function creditNoticeCopy(input: {
	threshold: CreditNoticeThreshold;
	organizationName?: string | null;
	status: string;
	includedCredits: number;
}): OrganizationCreditNoticeCopy {
	const who = input.organizationName?.trim() || "Your organization";
	const trial = input.status === "trial";
	const nextStep = trial
		? "buy a credit pack"
		: "buy a credit pack or turn on pay-as-you-go";
	const next = `${nextStep.charAt(0).toUpperCase()}${nextStep.slice(1)} to keep working.`;
	if (input.includedCredits === 0) {
		const subject = `${who} is on a plan without monthly credits`;
		const costOfWaiting =
			"Tedis and tool runs pause when no pack credits or pay-as-you-go room is left.";
		return {
			subject,
			story: `${subject}. ${costOfWaiting} ${next}`,
			nextStep,
			costOfWaiting,
		};
	}
	const subject = `${who} has used ${input.threshold}% of ${trial ? "its trial" : "this month's"} credits`;
	const until = trial
		? ". Trial credits do not renew"
		: " until the month resets";
	const story =
		input.threshold === 100
			? trial
				? `${subject}. Tedis and tool runs now pause, unless a credit pack covers them${until}. ${next}`
				: `${subject}. Tedis and tool runs now pause${until}, unless a credit pack or pay-as-you-go covers them. ${next}`
			: `${subject}. At 100%, tedis and tool runs pause${until}. ${next}`;
	return {
		subject,
		story,
		nextStep,
		costOfWaiting:
			input.threshold === 100
				? `Tedis and tool runs stay paused${until}.`
				: `At 100%, tedis and tool runs pause${until}.`,
	};
}

/**
 * What a member, or an admin watching them, reads when the member's monthly
 * cap reaches 80% or 100%. `recipientIsSubject` picks "you" or the member's
 * name.
 */
export function memberCreditNoticeCopy(input: {
	threshold: CreditNoticeThreshold;
	memberName?: string | null;
	recipientIsSubject: boolean;
	organizationName?: string | null;
}): CreditNoticeCopy {
	const who = input.recipientIsSubject
		? "You have"
		: `${input.memberName?.trim() || "A member"} has`;
	const subject = `${who} used ${input.threshold}% of ${input.recipientIsSubject ? "your" : "their"} monthly member cap`;
	const next = input.recipientIsSubject
		? "An admin can top you up for the rest of the month."
		: "Top them up or raise their cap to keep them working.";
	const story =
		input.threshold === 100
			? `${subject}. Work ${input.recipientIsSubject ? "you start" : "they start"} now pauses until the month resets or an admin tops ${input.recipientIsSubject ? "you" : "them"} up. ${next}`
			: `${subject}. At 100%, work ${input.recipientIsSubject ? "you start" : "they start"} pauses until the month resets or an admin tops ${input.recipientIsSubject ? "you" : "them"} up. ${next}`;
	return { subject, story };
}
