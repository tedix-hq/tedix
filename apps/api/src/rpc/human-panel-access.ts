import type { BaseContext } from "./orpc";

export const MY_CREDITS_SCOPE = "billing:read";
export const AGENT_SESSION_READ_SCOPE = "mcp:work.read";

export function memberCreditUserId(context: BaseContext): string | undefined {
	return context.authType === "user" ? context.user?.sub : undefined;
}

export function boardOwnerIdentity(context: BaseContext) {
	const descopeUserId = memberCreditUserId(context);
	if (!descopeUserId || !context.userId) return null;
	return { userId: context.userId, descopeUserId };
}

/** Availability for the optional reads on the signed-in OS surface. */
export function humanPanelAccess(context: BaseContext) {
	return {
		myCredits: Boolean(
			memberCreditUserId(context) &&
			(!context.oidcScopes || context.oidcScopes.includes(MY_CREDITS_SCOPE)) &&
			context.env.TEDIX_BILLING_SETTLEMENT_MODE === "managed" &&
			context.env.TEDIX_FLEET_AUTHORITY_MODE === "co-located",
		),
		agentSessions: Boolean(
			boardOwnerIdentity(context) &&
			(!context.oidcScopes ||
				context.oidcScopes.includes(AGENT_SESSION_READ_SCOPE)),
		),
	};
}
