export const WORKFLOW_TEDI_TASK_ID_HEADER = "X-Tedix-Workflow-Tedi-Task-Id";

const TEDI_TASK_PREFIX = "tedi:";

/** Parse `tedi:<tediId>:<runId>`. The run id can itself contain colons. */
export function parseTediTaskId(
	taskId: string,
): { tediId: string; runId: string } | null {
	if (!taskId.startsWith(TEDI_TASK_PREFIX)) return null;
	const rest = taskId.slice(TEDI_TASK_PREFIX.length);
	const sep = rest.indexOf(":");
	if (sep <= 0) return null;
	const tediId = rest.slice(0, sep);
	const runId = rest.slice(sep + 1);
	if (!tediId || !runId) return null;
	return { tediId, runId };
}

/** Restore only a bounded task receipt after the MCP edge strips inbound
 * trust headers. The caller must have passed service-binding authentication;
 * public OAuth/API-key ingress never retains a forged receipt. */
export function reassertTrustedWorkflowTediTaskId(
	headers: Headers,
	inboundTaskId: string | null,
	authType: string,
): void {
	headers.delete(WORKFLOW_TEDI_TASK_ID_HEADER);
	if (
		authType === "service-binding" &&
		inboundTaskId &&
		inboundTaskId.length <= 512 &&
		parseTediTaskId(inboundTaskId)
	) {
		headers.set(WORKFLOW_TEDI_TASK_ID_HEADER, inboundTaskId);
	}
}
