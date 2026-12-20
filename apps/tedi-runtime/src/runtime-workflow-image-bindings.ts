import type { WorkflowImageCleanupObligation } from "./workflow-image-cleanup-authority";
import type { WorkflowImageRef } from "./workflow-image-handoff";

export function workflowImageCleanupRunId(runId: string): string {
	return `workflow-image-cleanup:${encodeURIComponent(runId)}`;
}

export function sameWorkflowImageManifest(
	left: readonly WorkflowImageRef[],
	right: readonly WorkflowImageRef[],
): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

export function matchesWorkflowImageUpload(
	row: WorkflowImageCleanupObligation | undefined,
	expected: Pick<
		WorkflowImageCleanupObligation,
		"tediId" | "orgId" | "runId" | "workflowInstanceId" | "sessionKey" | "refs"
	>,
): row is WorkflowImageCleanupObligation {
	return (
		!!row &&
		!row.page &&
		!row.completed &&
		row.tediId === expected.tediId &&
		row.orgId === expected.orgId &&
		row.runId === expected.runId &&
		row.workflowInstanceId === expected.workflowInstanceId &&
		row.sessionKey === expected.sessionKey &&
		sameWorkflowImageManifest(row.refs, expected.refs) &&
		row.authority.runId === workflowImageCleanupRunId(expected.runId)
	);
}
