/** A failed routing turn can be replayed only before any action was selected. */
import { asRecord } from "@tedix/api-contract/utils/is-record";

export function isHomeRouteRetryable(run: {
	status: string;
	delegatedTediId?: string | null;
	childRunId?: string | null;
	metadata?: unknown;
}): boolean {
	if (run.status !== "failed" || run.delegatedTediId || run.childRunId)
		return false;
	const metadata = asRecord(run.metadata);
	const body = asRecord(metadata?.bodyExecutionResult);
	const error = asRecord(body?.error);
	const saved = asRecord(metadata?.redriveInput);
	return (
		metadata?.kernelRoute === null &&
		!metadata?.delegationWorkOrder &&
		!metadata?.approvalRequestId &&
		!metadata?.childRunId &&
		!metadata?.delegatedTediId &&
		!metadata?.homePlan &&
		!metadata?.kernelWriteProposal &&
		error?.kind === "model" &&
		error.retryable === true &&
		typeof saved?.content === "string"
	);
}
