import type { TediApprovalRequest } from "@tedix/db/schema/approvals";

/** A pending Home tool write: its decision must match the payload the reader saw. */
export function isPendingHomeToolProposal(
	row: Pick<TediApprovalRequest, "actionType" | "payload" | "status">,
) {
	return (
		row.status === "pending" &&
		row.actionType === "home.tool_write" &&
		row.payload.kind === "home_tool_write"
	);
}
