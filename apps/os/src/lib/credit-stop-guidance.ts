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

export function outOfCreditsText(
	detail: string,
	canManage: boolean,
	subject = "reply",
): string {
	const sentences = (detail.match(/.+?[.!?]+(?=\s|$)/gs) ?? []).map(
		(sentence) => sentence.trim(),
	);
	const facts = sentences.filter((sentence) =>
		canManage
			? !/^(An organization owner|On Settings|They can)\b/.test(sentence)
			: /^(Credits and caps renew|Trial credits do not renew|The trial ends)\b/.test(
					sentence,
				),
	);
	return [
		canManage
			? `There aren’t enough Tedix credits left for this ${subject}.`
			: `Your organization doesn’t have enough Tedix credits left for this ${subject}. Ask an organization owner to add credits, then try again.`,
		...(subject === "reply"
			? [
					"The blocked step costs nothing. Earlier AI calls may still affect your balance.",
				]
			: []),
		...facts,
		...(canManage &&
		facts.some((sentence) => sentence.startsWith("Trial credits do not renew"))
			? [
					"A plan with no included AI credits still needs enough pack credits, pay-as-you-go, or your organization's own API key.",
				]
			: []),
	].join(" ");
}
