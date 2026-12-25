/** Who asks for a lease; the same identity the shared store fences on. */
export type OrganizationAttemptIdentity = {
	executorType: "human" | "tedi" | "external_agent";
	executorId: string;
	sessionId?: string;
	externalSessionKey?: string;
};

export type OrganizationAttemptClaimInput = OrganizationAttemptIdentity & {
	orgId: string;
	workItemId: string;
	now: string;
};

export type OrganizationAttemptConfirmInput = {
	orgId: string;
	workItemId: string;
	fence: string;
	attemptId: string;
	expiresAt: string;
};

export type OrganizationAttemptReleaseInput = {
	orgId: string;
	workItemId: string;
	fence: string;
};

/** Serializable form of a refused call; the caller rebuilds the typed error. */
export type OrganizationAttemptError = {
	name: string;
	code: string;
	message: string;
	rejectionCode?: string;
	missingResourceKeys?: string[];
};

export type OrganizationAttemptResult<T> =
	| { ok: T }
	| { error: OrganizationAttemptError };

/** How long a claim may stay unconfirmed before another caller can take over. */
export const ORGANIZATION_ATTEMPT_CLAIM_TTL_MS = 60_000;

/**
 * The organization's Attempt lease authority. One serialized store per
 * organization decides who holds the lease for each Work Item, so parallel
 * claims produce one fence. Postgres owns the Attempt itself: admission,
 * budgets, reservations, renewal, settlement and the charge.
 */
export interface OrganizationAttemptRuntime {
	/** Take the one lease fence for a Work Item, or be refused. */
	organizationAttemptClaim(
		input: OrganizationAttemptClaimInput,
	): Promise<OrganizationAttemptResult<{ fence: string }>>;
	/** Bind a claimed fence to the Attempt the shared store created. */
	organizationAttemptConfirm(
		input: OrganizationAttemptConfirmInput,
	): Promise<OrganizationAttemptResult<{ confirmed: true }>>;
	/** Give up a claim whose Attempt was not created. */
	organizationAttemptRelease(
		input: OrganizationAttemptReleaseInput,
	): Promise<{ released: boolean }>;
}
