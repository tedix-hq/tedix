import type { OwnerToolApprovalExecution } from "@tedix/db/queries/owner-tool-approvals/execution";

export const OWNER_TOOL_CALL_KIND = "mcp_tool_call";

/** The server-stored call behind an owner tool approval, as the gateway parked it. */
export interface OwnerToolCallPayload {
	kind: typeof OWNER_TOOL_CALL_KIND;
	initiatedByUserId: string | null;
	appSlug: string;
	toolId: string;
	target: Record<string, unknown>;
	args: Record<string, unknown>;
	fingerprint: string;
	requestingAgent?: Record<string, unknown>;
	/** A tedi's own call: the gateway runs it as this tedi, never as a person. */
	requestingTedi?: Record<string, unknown>;
	workItemId?: string;
	execution?: OwnerToolApprovalExecution;
}
