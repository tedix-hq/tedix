import type { OrganizationAttemptResult } from "./organization-attempt-rpc";

/** One resource a lease holder asks to keep for its Attempt. */
export type OrganizationResourceClaim = {
	poolId: string;
	resourceKey: string;
	quantity: number;
	/** Null or 1 with an exclusive pool; otherwise the pool's capacity. */
	capacity: number;
};

export type OrganizationResourceReserveInput = {
	orgId: string;
	workItemId: string;
	/** The lease fence from `organizationAttemptClaim`. */
	fence: string;
	resources: OrganizationResourceClaim[];
	now: string;
	expiresAt: string;
};

export type OrganizationAgentSessionIdentity = {
	orgId: string;
	principalId: string;
	sessionId: string;
};

export type OrganizationAgentSessionState = "active" | "ended" | "revoked";

/**
 * The pilot organization's resource reservations and Work agent-session
 * state. A reservation needs the live lease fence for its Work Item, and a
 * competing holder of a full resource is refused. Session revocation is kept
 * in the same serialized store, so a restart of the store loses nothing. The
 * shared core store keeps verified external identity and the global lookup;
 * `organizationAgentSessionEntry` only narrows what that lookup returned.
 */
export interface OrganizationWorkStateRuntime {
	organizationResourceReserve(
		input: OrganizationResourceReserveInput,
	): Promise<OrganizationAttemptResult<{ reserved: number }>>;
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
