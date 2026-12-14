import type { heartbeatWorkItemAttempt } from "../work-items/attempt-heartbeat";
import type {
	pauseWorkItemAttempt,
	resumeWorkItemAttempt,
} from "../work-items/attempt-pause";
import type { settleWorkItemAttempt } from "../work-items/attempt-settlement";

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

export type OrganizationAttemptHeartbeatInput = Parameters<
	typeof heartbeatWorkItemAttempt
>[1];
export type OrganizationAttemptSettleInput = Parameters<
	typeof settleWorkItemAttempt
>[1];
export type OrganizationAttemptPauseInput = Parameters<
	typeof pauseWorkItemAttempt
>[1];
export type OrganizationAttemptResumeInput = Parameters<
	typeof resumeWorkItemAttempt
>[1];
type PausedAttempt = Awaited<ReturnType<typeof pauseWorkItemAttempt>>;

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
 * The pilot organization's Attempt lease authority. One serialized store per
 * organization decides who holds the lease for each Work Item, so parallel
 * claims produce one fence and callers holding an older fence fail before
 * they reach the shared store. The shared core store still owns admission,
 * budgets, reservations and the charge; this store keeps the lease fence and
 * one settlement receipt per Attempt, and no call assumes a transaction that
 * spans both stores.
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
	organizationAttemptHeartbeat(
		input: OrganizationAttemptHeartbeatInput,
	): Promise<
		OrganizationAttemptResult<
			Awaited<ReturnType<typeof heartbeatWorkItemAttempt>>
		>
	>;
	/**
	 * Pause the Attempt the lease names. The lease keeps its fence and holder
	 * and follows the pause hold, so no other caller can claim the Work.
	 */
	organizationAttemptPause(
		input: OrganizationAttemptPauseInput,
	): Promise<OrganizationAttemptResult<PausedAttempt>>;
	/** Resume a paused Attempt; only the lease's exact holder may. */
	organizationAttemptResume(
		input: OrganizationAttemptResumeInput,
	): Promise<OrganizationAttemptResult<PausedAttempt>>;
	/**
	 * The stored receipt for an exact settlement retry, or null when the
	 * Attempt has not settled. Runs before any check that needs a live Attempt.
	 */
	organizationAttemptReplay(input: OrganizationAttemptSettleInput): Promise<
		OrganizationAttemptResult<{
			receipt:
				| (Awaited<ReturnType<typeof settleWorkItemAttempt>> & {
						replayed: boolean;
				  })
				| null;
		}>
	>;
	organizationAttemptSettle(
		input: OrganizationAttemptSettleInput,
	): Promise<
		OrganizationAttemptResult<
			Awaited<ReturnType<typeof settleWorkItemAttempt>> & { replayed: boolean }
		>
	>;
}
