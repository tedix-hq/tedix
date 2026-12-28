import { buildCodeModeExecutionReceipt } from "@tedix/api-contract/utils/codemode-execution-receipt";
import type { CodeModeExecutionRefs } from "./codemode-execution";
import { CODE_MODE_RECEIPT_META_KEY } from "@tedix/mcp-shared/tool-result";

export function summarizeCodeModeReceipts(
	toolReceipts: CodeModeExecutionRefs["toolReceipts"],
) {
	const completionEvidence = toolReceipts.some((receipt) => !receipt.readOnly)
		? buildCodeModeExecutionReceipt(toolReceipts)
		: null;
	// Programs can return a projection that omits inner errors. Surface failed
	// calls by name and cause even when that projection looks successful.
	const failedReceipts = toolReceipts.filter(
		(receipt) => receipt.status === "failed" || receipt.status === "canceled",
	);
	const failures = failedReceipts.slice(0, 10).map((receipt) => ({
		tool: receipt.operation,
		...(receipt.error ? { error: receipt.error } : {}),
	}));
	const allInnerCallsFailed =
		failedReceipts.length > 0 && failedReceipts.length === toolReceipts.length;
	const actionReceipts = toolReceipts.flatMap((receipt) =>
		receipt.actionReceipt ? [receipt.actionReceipt] : [],
	);
	return { completionEvidence, failures, allInnerCallsFailed, actionReceipts };
}

export function codeModeCompactReceiptMeta(
	{ toolReceipts, credentialReceipts = [] }: CodeModeExecutionRefs,
	executionId: string,
) {
	if (
		!credentialReceipts.length &&
		(!toolReceipts.length || toolReceipts.some((receipt) => !receipt.readOnly))
	)
		return {};
	const credentials = credentialReceipts.slice(0, 100);
	return {
		[CODE_MODE_RECEIPT_META_KEY]: {
			executionId,
			...(credentials.length ? { credentials } : {}),
			...(credentialReceipts.length > credentials.length
				? { credentialsOmitted: credentialReceipts.length - credentials.length }
				: {}),
		},
	};
}
