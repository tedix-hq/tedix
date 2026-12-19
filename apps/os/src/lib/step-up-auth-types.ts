import type { FC } from "react";

export interface StepUpOptions {
	/**
	 * Descope flow ID to use for step-up auth.
	 * Must be configured in Descope Console → Flows.
	 * Defaults to "step-up".
	 */
	flowId?: string;
	/**
	 * Canonical Descope tenant for the resource being authorized. Without this,
	 * Descope reuses whichever tenant the shared auth cookie selected most
	 * recently, which can mint a valid step-up token for the wrong organization.
	 */
	tenantId?: string;
	/** Title shown in the step-up dialog. Defaults to "Confirm your identity". */
	title?: string;
	/** Local prompt when the Cloud title refers to identity verification. */
	localTitle?: string;
	/** Description shown below the title. */
	description?: string;
	/**
	 * Called when step-up could not complete (flow error, or a flow that
	 * returned no session token). The guarded action is NOT run. Use this to
	 * surface the failure — without it the dialog just closes.
	 */
	onFailure?: (message: string) => void;
	/**
	 * Operation discriminator (e.g. `admin-api-keys:create`). Supplying it opts
	 * the caller into surviving a redirecting step-up flow: the intent handed to
	 * `requireStepUp` is persisted under this key for the round trip.
	 */
	intentKey?: string;
	/**
	 * Re-open on mount and resume the returned Descope execution. The page
	 * decides this from `useStepUpResume`, which is what restored the caller's
	 * UI state in the first place.
	 */
	autoResume?: boolean;
	/**
	 * Called with the stepped-up token when an auto-resumed challenge succeeds.
	 * Re-issue the guarded mutation here.
	 */
	onResume?: StepUpCallback;
}

/**
 * Pass the Cloud session JWT or confirmed local owner token to
 * getAuthenticatedOsApi for the guarded mutation.
 */
export type StepUpCallback = (steppedUpToken: string) => void;

export interface StepUpAuthResult {
	/**
	 * Invokes `onSuccess` only after Cloud step-up or local confirmation.
	 *
	 * `intent` is the non-secret input of the guarded operation. It is persisted
	 * only when the hook was given an `intentKey`, and only so the operation can
	 * be replayed if the flow navigates away. Never pass a credential.
	 */
	requireStepUp: (onSuccess: StepUpCallback, intent?: unknown) => void;
	/**
	 * Render this component somewhere in your component tree.
	 * It mounts the step-up dialog when requireStepUp() is active.
	 */
	StepUpDialog: FC;
}

export interface StepUpResumeResult<T> {
	/** The restored operation input, or null when there is nothing to resume. */
	intent: T | null;
	/** A message to render when the round trip could not be completed. */
	failure: string | null;
}
