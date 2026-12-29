import { TURN_START_FAILED_PREFIX } from "@tedix/api-contract/utils/runtime-identity";
import { classifyProviderError } from "@tedix/context-core/provider-error";
import { billingPolicyDeniedWorkflowResult } from "./billing-policy-denial";
import { isTransientWorkflowRedriveError } from "./durable-object-recovery";
import { runtimeErrorWorkflowResult } from "./runtime-error-settlement";
import { logTediRuntimeFailure } from "./runtime-failure-log";

/** Outages of the services a start reads; these keep the full retry budget. */
const TRANSIENT_START_PATTERN =
	/time(?:d )?-?out|deadline|unavailable|connection|abort|busy|D1_ERROR|\b(?:408|409|425|429|5\d\d)\b/i;

/**
 * Mark an error thrown before the model was called. Known outcomes and passing
 * outages come back unchanged, so their own settlement or retries still apply.
 */
export function markTurnStartFailure(error: unknown): unknown {
	logTediRuntimeFailure("tedi.runtime.turn_start_failed", error);
	const message = error instanceof Error ? error.message : String(error);
	const provider = classifyProviderError(error);
	if (
		billingPolicyDeniedWorkflowResult(error) ||
		runtimeErrorWorkflowResult(error) ||
		isTransientWorkflowRedriveError(error) ||
		provider.family !== "unknown" ||
		TRANSIENT_START_PATTERN.test(message)
	)
		return error;
	return new Error(`${TURN_START_FAILED_PREFIX}${message}`, { cause: error });
}

/**
 * A start that fails again on the second try, 15 to 30 seconds later, fails the
 * same way each time. End the run then so people hear about it, instead of
 * after the last retry about eight minutes later. A slow start throws nothing
 * and is unaffected.
 */
export function turnStartFailureWorkflowResult(
	error: unknown,
	attempt: number,
) {
	const message = error instanceof Error ? error.message : String(error);
	if (attempt < 2 || !message.startsWith(TURN_START_FAILED_PREFIX)) return null;
	return {
		text: "",
		stopReason: "runtime_error" as const,
		error: message.slice(0, 512),
	};
}
