import type { WorkspaceFileActionResult } from "@tedix/api-contract/schemas/workspace-file-action";
import type { WorkspaceStorage } from "./runtime";
import type { ApprovalRow } from "./workspace-chat-rows";

interface ApprovalReceipt {
	applied: boolean;
	turnId?: string;
}

export function createWorkspaceApprovalStore(store: WorkspaceStorage) {
	return {
		find(approvalId: string): ApprovalRow | undefined {
			return store.exec<ApprovalRow>(
				"SELECT * FROM approvals WHERE approval_id = ?",
				approvalId,
			)[0];
		},
		findInConversation(
			approvalId: string,
			conversationId: string,
		): ApprovalRow | undefined {
			return store.exec<ApprovalRow>(
				"SELECT * FROM approvals WHERE approval_id = ? AND conversation_id = ?",
				approvalId,
				conversationId,
			)[0];
		},
		status(approvalId: string): ApprovalRow["status"] | undefined {
			return store.exec<{ status: ApprovalRow["status"] }>(
				"SELECT status FROM approvals WHERE approval_id = ?",
				approvalId,
			)[0]?.status;
		},
		pendingLike(approval: ApprovalRow): string[] {
			return store
				.exec<{ approval_id: string }>(
					"SELECT approval_id FROM approvals WHERE turn_id = ? AND resource = ? AND action_class = ? AND status = 'pending' AND approval_id != ? ORDER BY rowid ASC",
					approval.turn_id,
					approval.resource,
					approval.action_class,
					approval.approval_id,
				)
				.map((row) => row.approval_id);
		},
		rememberKindForTurn(approval: ApprovalRow) {
			const key = `approve-all:${approval.turn_id}`;
			const kinds = store.get<string[]>(key) ?? [];
			const kind = `${approval.resource}:${approval.action_class}`;
			if (!kinds.includes(kind)) store.put(key, [...kinds, kind]);
		},
		recordDecision(
			approvalId: string,
			status: "sending" | "denied",
			by: string,
			at: string,
		) {
			store.run(
				"UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE approval_id = ?",
				status,
				by,
				at,
				approvalId,
			);
		},
		interrupted() {
			// Older workspaces used approved for the same window.
			return store.exec<ApprovalRow>(
				"SELECT * FROM approvals WHERE status IN ('sending', 'approved')",
			);
		},
		recordExecution(
			approvalId: string,
			status: "applied" | "failed" | "unknown",
		) {
			store.run(
				"UPDATE approvals SET status = ? WHERE approval_id = ?",
				status,
				approvalId,
			);
		},
		receipt(approvalId: string) {
			return store.get<ApprovalReceipt>(`approval-result:${approvalId}`);
		},
		saveReceipt(approvalId: string, receipt: ApprovalReceipt) {
			store.put(`approval-result:${approvalId}`, receipt);
		},
		waitingTurn(approvalId: string) {
			return store.get<string>(`approval-wait:${approvalId}`);
		},
		saveWaitingTurn(approvalId: string, turnId: string) {
			store.put(`approval-wait:${approvalId}`, turnId);
		},
		clearWaitingTurn(approvalId: string) {
			store.delete(`approval-wait:${approvalId}`);
		},
		saveFileUndo(
			approvalId: string,
			undo: NonNullable<WorkspaceFileActionResult["undo"]>,
		) {
			store.put(`file-action-undo:${approvalId}`, undo);
		},
	};
}
