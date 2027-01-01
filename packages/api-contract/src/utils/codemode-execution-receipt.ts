import {
	type CompletionEvidence,
	CompletionEvidenceSchema,
	type CompletionEvidenceStatus,
} from "../schemas/execution-evidence";

export const APPLIED_HIGH_RISK_WRITE = "tedix/appliedHighRiskWrite";

/** One inner namespaced tool call a Code Mode program made. */
export interface CodeModeToolReceipt {
	operation: string;
	status: CompletionEvidenceStatus;
	/** Failure detail for the outer result, even if the program drops it. */
	error?: string;
}

const CODE_MODE_RECEIPT_OPERATIONS_SHOWN = 5;

/**
 * Summarize the executor's tool receipts independently of the program's return
 * value, which can omit them. This attests to the calls, not task completion.
 * Discovery-only programs and pure computations have no tool receipts.
 */
export function buildCodeModeExecutionReceipt(
	receipts: readonly CodeModeToolReceipt[],
): CompletionEvidence | null {
	if (receipts.length === 0) return null;
	const total = receipts.length;
	const succeeded = receipts.filter((r) => r.status === "succeeded").length;
	const failed = receipts.some(
		(r) => r.status === "failed" || r.status === "canceled",
	);
	const status: CompletionEvidenceStatus = failed
		? "failed"
		: succeeded === total
			? "succeeded"
			: "partial";
	const shown = receipts
		.slice(0, CODE_MODE_RECEIPT_OPERATIONS_SHOWN)
		.map((r) => `${r.operation}=${r.status}`)
		.join(", ");
	const operations =
		total > CODE_MODE_RECEIPT_OPERATIONS_SHOWN
			? `${shown}, +${total - CODE_MODE_RECEIPT_OPERATIONS_SHOWN} more`
			: shown;
	return CompletionEvidenceSchema.parse({
		operation: "tedix_mcp_code",
		status,
		supportedClaims:
			status === "failed"
				? []
				: [
						`${succeeded} of ${total} Code Mode tool call(s) returned successfully (${operations})`,
					],
		unsupportedClaims:
			status === "succeeded"
				? ["the delegated task's goal was achieved"]
				: [
						"every tool call in this Code Mode program succeeded",
						"the delegated task's goal was achieved",
					],
		evidenceRefs: [],
		providerConfirmation: "unknown",
		target: null,
		instruction:
			status === "failed"
				? "Report the failure honestly. Retry only after changing the cause or the call arguments."
				: status === "partial"
					? "Label the result partial and name which calls did not succeed."
					: "These calls ran. Claim only what their results show, never that the task is complete.",
		retry: {
			key: "tedix_mcp_code",
			attempts: 0,
			limit: 2,
			blocked: false,
			retryable: status !== "succeeded",
		},
	});
}
