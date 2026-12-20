import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { billingPolicyDenialCode } from "./billing-policy-denial";
import { isDurableObjectDeploymentResetError } from "./durable-object-recovery";
import {
	CONVERSATION_TURN_DEADLINE_MESSAGE,
	MODEL_TURN_FAILED_PREFIX,
} from "./runtime-error-settlement";
import {
	runtimeFailureClasses,
	runtimeFailureName,
} from "./runtime-failure-classification";
import {
	type ConversationTurnStage,
	logTediRuntimeFailure,
} from "./runtime-failure-log";

/**
 * The thrown value's class as declared in code (the bundle keeps names). A
 * caller can set `error.name`, but not the constructor of a value thrown here.
 */
function thrownClassName(error: unknown): string {
	try {
		if (error && typeof error === "object") {
			const name = Object.getPrototypeOf(error)?.constructor?.name;
			if (typeof name === "string" && /^[A-Za-z_$][\w$]{0,63}$/.test(name))
				return name;
		}
	} catch {
		// Fall back to the structural type below.
	}
	return exceptionTopology(error).type;
}

/** An HTTP status carried by the error or its first causes, if any. */
function upstreamStatus(error: unknown): number | undefined {
	let current: unknown = error;
	for (
		let depth = 0;
		depth < 4 && current && typeof current === "object";
		depth++
	) {
		try {
			const record = current as { status?: unknown; statusCode?: unknown };
			const status = record.status ?? record.statusCode;
			if (
				Number.isInteger(status) &&
				(status as number) >= 100 &&
				(status as number) <= 599
			)
				return status as number;
			current = (current as { cause?: unknown }).cause;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** A proxied facet tool threw: name the tool, its error class and any status. */
export function logTediProxiedToolFailure(tool: string, error: unknown): void {
	const status = upstreamStatus(error);
	console.error({
		component: "tedi-runtime",
		event: "tedi.facet.proxied_tool_failed",
		tool: tool.slice(0, 128),
		errorName: thrownClassName(error),
		...(status !== undefined ? { status } : {}),
		exception: exceptionTopology(error),
		...runtimeFailureClasses(error),
	});
}

export function logTediConversationTurnFailure(
	error: unknown,
	stage: ConversationTurnStage,
	wallMs: number,
): void {
	const errorName = runtimeFailureName(error);
	const status = upstreamStatus(error);
	const billingCode = billingPolicyDenialCode(error);
	const deploymentReset = isDurableObjectDeploymentResetError(error);
	const message = error instanceof Error ? error.message : "";
	const reason =
		message === CONVERSATION_TURN_DEADLINE_MESSAGE
			? "turn_deadline"
			: deploymentReset
				? "deployment_reset"
				: billingCode
					? "billing_policy_denied"
					: errorName === "TimeoutError"
						? "timeout"
						: message.startsWith(MODEL_TURN_FAILED_PREFIX)
							? "model_submission_failed"
							: "execution_failed";
	logTediRuntimeFailure(
		"tedi.facet.conversation_turn_failed",
		error,
		deploymentReset || billingCode ? "warn" : "error",
		{
			errorName,
			stage,
			reason,
			wallMs,
			...(billingCode ? { billingCode } : {}),
			...(status !== undefined ? { status } : {}),
		},
	);
}
