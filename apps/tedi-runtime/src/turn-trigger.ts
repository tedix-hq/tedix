import { hashAnalyticsLabel } from "@tedix/api-contract/schemas/facet-turn-analytics";
import { isStateChangeSession } from "./cognitive-addenda";
import type { TrustedInstructionOrigin } from "./inference-guardrails";
import type { SurfaceTrust } from "./turn-trust";

/** What started a durable tedi turn, as far as its trusted inputs show. */
export type TurnTriggerKind =
	/** A signed-in member sent it or waits for it. */
	| "person"
	/** A persisted schedule fired it. */
	| "schedule"
	/** The board assigned this tedi a Work Item. */
	| "work_wake"
	/** A detached command finished. */
	| "command_wake"
	/** A source notification or the tedi's own review cycle. */
	| "source_wake"
	/** Home delegated Work with nobody waiting in a chat. */
	| "delegation"
	/** The next segment of a delegated turn after its command finished. */
	| "continuation"
	/** A service or agent call with no member behind it. */
	| "caller"
	/** An inbound email. */
	| "email";

export function turnTriggerKind(input: {
	trustedInstructionOrigin?: TrustedInstructionOrigin;
	workItemId?: string;
	homeRunId?: string;
	personalRequest?: boolean;
	personChatConversationId?: string;
	actingUserId?: string;
	computerContinuation?: number;
	sessionKey: string;
}): TurnTriggerKind {
	if (input.trustedInstructionOrigin === "computer_execution")
		return "command_wake";
	if (input.trustedInstructionOrigin === "cron")
		return input.workItemId ? "work_wake" : "schedule";
	if (input.personalRequest === true || input.personChatConversationId)
		return "person";
	if (input.workItemId && input.homeRunId)
		return (input.computerContinuation ?? 0) > 0
			? "continuation"
			: "delegation";
	if (input.actingUserId) return "person";
	if (isStateChangeSession(input.sessionKey)) return "source_wake";
	return "caller";
}

/**
 * Direct sign-in attribution: the member who sent a turn or wrote its tedi
 * cron. Work and skill timers must resolve their authority from durable records.
 */
export function turnSignInUserId(
	input: Parameters<typeof turnTriggerKind>[0] & {
		trust?: SurfaceTrust;
		executionRestriction?: unknown;
		scheduledBy?: string;
		scheduledSkillSignIn?: unknown;
	},
): string | undefined {
	if (
		(input.trust ?? "trusted") !== "trusted" ||
		input.executionRestriction ||
		input.scheduledSkillSignIn ||
		input.workItemId ||
		input.homeRunId
	)
		return undefined;
	switch (turnTriggerKind(input)) {
		case "person":
			return input.actingUserId;
		case "schedule":
			return input.scheduledBy;
		default:
			return undefined;
	}
}

/** A stable log reference for a tedi that does not reveal its id. */
export function tediLogRef(tediId: string | null | undefined): string {
	return hashAnalyticsLabel(tediId ?? "");
}
