import type { OrganizationAttemptResult } from "./organization-attempt-rpc";

export type OrganizationAgentSessionIdentity = {
	orgId: string;
	principalId: string;
	sessionId: string;
};

export type OrganizationAgentSessionState = "active" | "ended" | "revoked";

/**
 * The organization's Work agent-session state. Session revocation is kept
 * in the same serialized store, so a restart of the store loses nothing. The
 * shared core store keeps verified external identity and the global lookup;
 * `organizationAgentSessionEntry` only narrows what that lookup returned.
 */
export interface OrganizationWorkStateRuntime {
	organizationAgentSessionRecord(
		input: OrganizationAgentSessionIdentity & {
			state: "active" | "ended";
			now: string;
		},
	): Promise<
		OrganizationAttemptResult<{ state: OrganizationAgentSessionState }>
	>;
	organizationAgentSessionRevoke(
		input: OrganizationAgentSessionIdentity & { now: string },
	): Promise<{ state: "revoked" }>;
	/**
	 * Whether this session may enter. Unknown sessions are allowed: the core
	 * lookup that found them stays the authority for sessions this store never
	 * saw. An ended or revoked record always refuses.
	 */
	organizationAgentSessionEntry(
		input: OrganizationAgentSessionIdentity,
	): Promise<{ allowed: boolean; state: OrganizationAgentSessionState | null }>;
}
