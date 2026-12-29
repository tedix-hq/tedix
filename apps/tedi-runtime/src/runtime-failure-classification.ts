import { exceptionTopology } from "@tedix/worker-kit/exception-topology";

/**
 * Code-owned and infrastructure phrases that are safe to name. Matching only
 * reports which fixed phrases occur; the message text itself is never logged.
 */
const SAFE_FAILURE_PHRASES = [
	"context_length_exceeded",
	"no such column",
	"no such table",
	"SQLITE_ERROR",
	"SQLITE_BUSY",
	"D1_ERROR",
	"Cannot use a pool after calling end on the pool",
	"Network connection lost",
	"will never generate a response",
	"exceeded timeout",
	"timed out",
	"Model stream deadline exceeded",
	"Provider stream idle timeout",
	"delegated wall-clock deadline reached",
	"Pi turn configuration is waiting on unfinished work",
	"Native Pi submission has no owned answer",
	"Native Pi answer ownership mismatch",
	"Pending Pi submission lost its original run configuration",
	"overloaded",
	"storage caused object to be reset",
	"reset because its code was updated",
	"exceeded its memory limit",
	"Inference blocked by billing policy",
	"Inference admission service temporarily unavailable",
	"Billing admission returned an invalid response",
	"Billing admission changed the settlement mode",
	"Execution admission expired before send",
	"Paid inference requires",
	"Provider dispatch has no prepared attempt",
	"changed before dispatch",
	"changed from admitted dispatch",
	"admitted dispatch is missing",
	"Incomplete Home-supervised MCP authority context",
	"canceled before dispatch",
	"Private inference",
	"not configured in the trusted model catalog",
	"Compaction summary empty",
	"Compaction source branch changed",
	"Compaction already dispatched; reconciliation required",
	"Compaction model result unknown; reconciliation required",
	"Compaction dispatched without verified commit; reconciliation required",
	"Compaction dispatched journal changed",
	"Missing original compaction operation",
	"Compaction terminal receipt missing",
	"Azure OpenAI observer",
	"constraint failed",
	"Chat inference denied for canceled or stopped run",
	"Chat inference requires a run identity",
	"Runtime admission denies new work",
	"Parent service generation changed",
	"Conflicting inference receipt",
	"Durable provider-call ceiling reached",
	"Inference ended without a durable usage receipt",
	"Interrupted tool effects require reconciliation",
	"Invalid durable",
	"Invalid inference token estimate",
	"Invalid provider",
	"Original accounting requires explicit state cutover",
	"Pi accounting invocation was not initialized",
	"Pi accounting requires a run identity",
	"Provider dispatch has no started reserved attempt",
	"Step receipt has no",
	"durable inference attempt",
] as const;

/** Error class names this runtime or the platform assigns; never caller text. */
const SAFE_FAILURE_NAMES: ReadonlySet<string> = new Set([
	"PiAccountingError",
	"CompactionReconciliationError",
	"BillingAdmissionError",
	"AiRequestTooLargeError",
	"TimeoutError",
	"AbortError",
	"MissingTediSecretError",
	"TediAccessKeyRotateAtError",
	"StateBatchOperationError",
	"BrowserBudgetExceededError",
	"WorkspacePathError",
	"ChatTurnReceiptError",
	"DelegationStateDeniedError",
]);

/** The thrown error's own class when code-owned, else its safe topology type. */
export function runtimeFailureName(error: unknown): string {
	try {
		if (error instanceof Error && SAFE_FAILURE_NAMES.has(error.name))
			return error.name;
	} catch {
		// Fall back to the structural type below.
	}
	return exceptionTopology(error).type;
}

export function runtimeFailureClasses(
	error: unknown,
	{ includeText = false } = {},
): {
	messageClass?: string[];
	exceptionNames?: string[];
} {
	const texts = includeText && typeof error === "string" ? [error] : [];
	const names: string[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < 4; depth++) {
		try {
			if (!(current instanceof Error)) break;
			texts.push(String(current.message));
			if (SAFE_FAILURE_NAMES.has(current.name)) names.push(current.name);
			current = current.cause;
		} catch {
			break;
		}
	}
	const haystack = texts.join("\n").toLowerCase();
	const matched = SAFE_FAILURE_PHRASES.filter((phrase) =>
		haystack.includes(phrase.toLowerCase()),
	);
	return {
		...(matched.length ? { messageClass: matched } : {}),
		...(names.length ? { exceptionNames: names } : {}),
	};
}

/** Analytics dimensions must not take an untrusted Error name. */
export function runtimeFailureType(error: unknown): string {
	return exceptionTopology(error).type;
}
