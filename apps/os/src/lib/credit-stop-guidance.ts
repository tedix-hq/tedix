import { isLocalSession } from "@/lib/local-inference";
import { readRuntimeInferenceDenial } from "@tedix/api-contract/schemas/runtime-entitlements";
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
			: `Your organization doesn’t have enough Tedix credits left for this ${subject}. Ask an organization owner or admin to add credits, then try again.`,
		...facts,
	].join(" ");
}
