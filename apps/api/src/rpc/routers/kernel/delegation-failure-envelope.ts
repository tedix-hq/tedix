/**
 * Structured delegation-failure envelope (Cloudflare `AgentToolFailure`
 * pattern): a machine-readable failure the kernel model, Tedix OS, and automation
 * can reason about — retry vs wake vs surface — instead of parsing an error
 * string. Carried in run/event metadata under `delegationFailure`.
 */
export interface DelegationFailureEnvelope {
	ok: false;
	status: "failed";
	/** Terminal reason key — `dispatch_failed` (transport/enqueue error) or `runtime_unavailable` (preflight: target unreachable/stopped). */
	reason: string;
	/** Human-readable error detail (unchanged from `delegationError`). */
	error: string;
	/**
	 * Whether re-dispatching the same work order is a sensible next step.
	 * Transport-ish dispatch errors are retryable; a preflight-unreachable
	 * runtime needs a wake (or operator attention) first, not a blind retry.
	 */
	retryable: boolean;
	/** True when the child may still execute despite the parent settling. */
	childStillRunning: boolean;
}

export function buildDelegationFailureEnvelope(input: {
	reason: string;
	error: string;
	childStillRunning?: boolean;
}): DelegationFailureEnvelope {
	return {
		ok: false,
		status: "failed",
		reason: input.reason,
		error: input.error,
		retryable: input.reason === "dispatch_failed" && !input.childStillRunning,
		childStillRunning: input.childStillRunning ?? false,
	};
}
