/** Deterministic run fences cannot heal by replaying the same durable run. */
import {
	isProviderErrorWorkflowResult,
	type ProviderErrorWorkflowResult,
} from "./provider-error-settlement";

import {
	isBillingPolicyDeniedWorkflowResult,
	type BillingPolicyDeniedWorkflowResult,
} from "./billing-reservation-client";

/** A native Pi submission ended failed; replaying its id re-reads that failure. */
export const MODEL_TURN_FAILED_PREFIX = "Model turn failed: ";

export interface RuntimeErrorWorkflowResult {
	text: string;
	stopReason: "runtime_error";
	error: string;
}

export function runtimeErrorWorkflowResult(
	error: unknown,
): RuntimeErrorWorkflowResult | null {
	const message = error instanceof Error ? error.message : String(error);
	if (
		message !== "cron_tool_failure" &&
		message !== "Durable provider-call ceiling reached" &&
		message !==
			"Interrupted tool effects require reconciliation before recovery" &&
		message !== "Paid inference requires private native origin capture" &&
		message !==
			"Requested model is not configured or its provider is unavailable" &&
		message !==
			"Default model is not configured in the trusted model catalog" &&
		message !== "Pending Think submission prevents Pi transcript migration" &&
		message !==
			"Pending Think facet receipt requires reconciliation before Pi migration" &&
		message !== "Pending Pi submission lost its original run configuration" &&
		// Pi accounting persists receipt faults per run, so every retry rereads them.
		message !== "Conflicting inference receipt" &&
		!message.startsWith(MODEL_TURN_FAILED_PREFIX) &&
		!message.startsWith("Delegation preflight failed: ") &&
		!message.startsWith("capability tool unavailable: ") &&
		!message.startsWith("capability gap: ") &&
		!message.startsWith("delegated_work_authority_lost: ") &&
		!message.startsWith("Chat inference denied for stopped run: ") &&
		!message.startsWith("Chat inference denied for canceled or stopped run: ")
	)
		return null;
	return {
		text: "",
		stopReason: "runtime_error",
		error: message.slice(0, 512),
	};
}

/** Native Workflow completion may carry a logical failure, never success. */
export function isTerminalFailureWorkflowResult(
	result: unknown,
): result is
	| RuntimeErrorWorkflowResult
	| ProviderErrorWorkflowResult
	| BillingPolicyDeniedWorkflowResult {
	if (!result || typeof result !== "object") return false;
	const value = result as Record<string, unknown>;
	return (
		typeof value.text === "string" &&
		typeof value.error === "string" &&
		(value.stopReason === "runtime_error" ||
			isProviderErrorWorkflowResult(result) ||
			isBillingPolicyDeniedWorkflowResult(result))
	);
}
