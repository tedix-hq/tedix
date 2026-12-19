import type { GuestTurnScope } from "@tedix/api-contract/schemas/tedi-guest-turn";

export const NOT_A_PERSON =
	"This tedi's own skills and tools are only used when a signed-in person who may pick it sent the message.";
const NOT_THE_OWNER =
	"A personal tedi's own skills and tools are only used by its owner.";
export const SHARED_WORKSPACE =
	"This tedi's connected accounts are only used in a chat private to you.";

/** Why this sender gets none of the tedi's own skills or tools, or null. */
export function guestToolsRefusal(scope: GuestTurnScope): string | null {
	if (scope.trust !== "trusted" || !scope.senderUserId) return NOT_A_PERSON;
	if (scope.tediOwnerUserId && scope.tediOwnerUserId !== scope.senderUserId)
		return NOT_THE_OWNER;
	return null;
}

/**
 * Whether the tedi learns from a guest turn. A personal tedi learns only from
 * a workspace nobody but its owner can open, the same rule as for bringing its
 * memory into a workspace. An organization tedi learns only from a workspace
 * private to the sender, and from no shared workspace, UNTIL THE OWNER DECIDES
 * whether organization tedis may learn from shared workspaces. A turn nobody
 * signed in for is never learned from.
 */
export function guestTurnLearnRefusal(scope: GuestTurnScope): string | null {
	if (scope.trust !== "trusted" || !scope.senderUserId)
		return "Only a turn sent by a signed-in person is learned from.";
	if (scope.tediOwnerUserId && scope.tediOwnerUserId !== scope.senderUserId)
		return "A personal tedi learns only from its owner's turns.";
	if (scope.othersCanOpen)
		return "A tedi learns only from a workspace private to the sender.";
	return null;
}
