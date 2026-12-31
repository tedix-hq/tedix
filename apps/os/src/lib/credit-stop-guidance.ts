import { isLocalSession } from "@/lib/local-inference";
import {
	readRuntimeInferenceDenial,
	type RuntimeEntitlementDenialCode,
	runtimeInferenceDenialReason,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import type { OsCallerAuthority } from "@tedix/api-contract/schemas/user-settings";

export function canManageCredits(authority: OsCallerAuthority | undefined) {
	return (
		!isLocalSession() &&
		authority?.permissions?.includes("billing:manage") === true &&
		(authority.role === "owner" ||
			authority.role === "admin" ||
			authority.permissions.includes("platform:admin"))
	);
}

/** Whether a reply was refused because the organization has too few credits. */
export function refusedForCredits(turn: ChatTurn | undefined): boolean {
	return (
		turn?.status === "error" &&
		!!turn.errorKind &&
		!!turn.error &&
		readRuntimeInferenceDenial(turn.error)?.code ===
			"monthly_credit_limit_reached"
	);
}

/** Why AI is paused without a running plan, and the one page that helps. */
export function planStopGuidance(
	code: RuntimeEntitlementDenialCode,
	canManage: boolean,
) {
	const payment = code === "subscription_inactive";
	return {
		text: `${runtimeInferenceDenialReason(code)} ${
			canManage
				? payment
					? "Check it in Billing to continue."
					: "Choose a plan and check how AI replies will be funded in Billing."
				: `Ask an organization owner to ${payment ? "check it in Billing" : "choose a plan"}.`
		} Your files and past chats stay.`,
		link: canManage
			? payment
				? { label: "Open Billing", href: "/admin/billing" }
				: { label: "Choose a plan", href: "/admin/billing?tab=plan" }
			: { label: "See who can help", href: "/team?tab=members&role=owner" },
	};
}

/** "January 10, 2027 (UTC)" as "January 10"; Billing shows the full date. */
const withoutYear = (sentence: string) =>
	sentence.replace(/(?:, \d{4})? \(UTC\)$/, "");

/**
 * Why a reply or task stopped for lack of credits, in at most two sentences.
 * The links beside it lead to Billing, which has the longer explanation.
 * Only someone who manages credits sees the organization's amounts.
 */
export function outOfCreditsText(
	detail: string,
	canManage: boolean,
	subject = "reply",
): string {
	const sentences = (detail.match(/.+?[.!?]+(?=\s|$)/gs) ?? []).map(
		(sentence) => sentence.trim().replace(/[.!?]+$/, ""),
	);
	if (!canManage) {
		const waiting = sentences.find((sentence) =>
			/^(Credits and caps renew|Trial credits do not renew)\b/.test(sentence),
		);
		return `Your organization doesn’t have enough Tedix credits left for this ${subject}. Ask an organization owner to add credits${waiting ? `; ${withoutYear(waiting).replace(/^[CT]/, (first) => first.toLowerCase())}` : ""}.`;
	}
	const renewal = sentences
		.filter((sentence) =>
			/^(Credits and caps renew|Trial credits do not renew|The trial ends|Credit packs do not renew|The plan includes no monthly credits|Monthly limits start again|The (plan's credits and the )?pay-as-you-go limit starts? again)\b/.test(
				sentence,
			),
		)
		.map((sentence, index) =>
			withoutYear(index ? sentence.replace(/^The\b/, "the") : sentence),
		)
		.join("; ");
	const amounts =
		/\b(?:Only ([\d,]+(?:\.\d+)?)|No) credits? (is|are) left( under the monthly pay-as-you-go limit of €[\d,.]+)?, and this needs at least ([\d,]+)\./.exec(
			detail,
		);
	const needed = /^This needs at least ([\d,]+) credits?\./.exec(detail)?.[1];
	const limitReached = sentences.find((sentence) =>
		/^The monthly pay-as-you-go limit .+ is reached/.test(sentence),
	);
	const short = amounts
		? `This ${subject} needs at least ${amounts[4]} Tedix ${amounts[4] === "1" ? "credit" : "credits"} and ${amounts[1] ?? "none"} ${amounts[2]} left${amounts[3] ?? ""}.`
		: limitReached
			? `${limitReached}, so this ${subject} stopped.`
			: needed
				? `This ${subject} needs at least ${needed} Tedix ${needed === "1" ? "credit" : "credits"}.`
				: `There aren’t enough Tedix credits left for this ${subject}.`;
	const next = sentences.some((sentence) =>
		sentence.startsWith("Start a new chat"),
	)
		? "This conversation is long; start a new chat to continue with the credits left"
		: renewal;
	return next ? `${short} ${next}.` : short;
}
