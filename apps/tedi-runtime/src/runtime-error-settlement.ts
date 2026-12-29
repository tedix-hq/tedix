/** Deterministic run fences cannot heal by replaying the same durable run. */
import {
	isProviderErrorWorkflowResult,
	type ProviderErrorWorkflowResult,
} from "./provider-error-settlement";

import {
	isBillingPolicyDeniedWorkflowResult,
	type BillingPolicyDeniedWorkflowResult,
} from "./billing-policy-denial";

/** A native Pi submission ended failed; replaying its id re-reads that failure. */
export const MODEL_TURN_FAILED_PREFIX = "Model turn failed: ";
export const CONVERSATION_TURN_DEADLINE_MESSAGE =
	"Conversation facet turn deadline exceeded";

export interface RuntimeErrorWorkflowResult {
	text: string;
	stopReason: "runtime_error";
	error: string;
}

/** Said instead of answering with another model, which could use Tedix credits. */
export const CHOSEN_MODEL_GONE_MESSAGE =
	"The chosen model is not available any more, and Tedix did not switch to another. Choose a model in this tedi's settings, then try again.";

export function runtimeErrorWorkflowResult(
	error: unknown,
): RuntimeErrorWorkflowResult | null {
	const message = error instanceof Error ? error.message : String(error);
	if (
		message !== "cron_tool_failure" &&
		message !== CONVERSATION_TURN_DEADLINE_MESSAGE &&
		message !== "Durable provider-call ceiling reached" &&
		message !==
			"Interrupted tool effects require reconciliation before recovery" &&
		message !== "Paid inference requires private native origin capture" &&
		message !== CHOSEN_MODEL_GONE_MESSAGE &&
		message !==
			"Default model is not configured in the trusted model catalog" &&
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
