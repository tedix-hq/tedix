import type { WorkspaceChatApproval } from "@tedix/api-contract/schemas/workspace-unread";
import type { TenantDataPort } from "./data-port-tenant";
import type { ActorKind, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { PendingApproval, ReviewedChange } from "./prompt";
import type { WorkspaceStorage } from "./runtime";
import type { StagedChanges, StagedOutputState } from "./staged-change-store";
import { decidedWords, suggestedBy } from "./document-suggestions";
import { stepLabel } from "./step-labels";
import type { WaitingApproval } from "./wire-control-frames";
import {
	approvalParties,
	type ApprovalRow,
	type TurnRow,
} from "./workspace-chat-rows";

/** The most waiting requests one hello carries. */
const WAITING_APPROVALS_LIMIT = 200;

/** The most decided staged changes a new turn is told about. */
const REVIEWED_CHANGES_LIMIT = 20;

const REVIEW_OUTCOME: Record<string, string> = {
	applied: "applied",
	failed: "accepted, but it failed; nothing was changed",
	denied: "rejected; nothing was changed",
	expired: "expired without a decision; nothing was changed",
};

interface ApprovalsHost {
	readonly events: Pick<SqlEventLedger, "ofTurn">;
	readonly store: Pick<WorkspaceStorage, "exec">;
	readonly turn: (turnId: string) => TurnRow | undefined;
	readonly dataPort: (
		scope: WorkspaceScope,
		actorKind: ActorKind,
	) => Pick<TenantDataPort, "getOutput">;
	readonly staged: Pick<StagedChanges, "get" | "decided">;
}

export function createWorkspacePlanApprovals(host: ApprovalsHost) {
	/**
	 * Every request in the workspace still waiting for a person, oldest first,
	 * as each was announced. A chat shows them all, whichever conversation
	 * asked.
	 */
	function waitingApprovals(): WaitingApproval[] {
		const rows = host.store.exec<ApprovalRow>(
			`SELECT * FROM approvals WHERE status = 'pending' ORDER BY rowid ASC LIMIT ${WAITING_APPROVALS_LIMIT}`,
		);
		const announced = new Map<string, WaitingApproval>();
		for (const turnId of new Set(rows.map((row) => row.turn_id)))
			for (const event of host.events.ofTurn(turnId, "approval.requested"))
				if (event.type === "approval.requested")
					announced.set(event.approvalId, {
						approvalId: event.approvalId,
						conversationId: event.conversationId,
						turnId: event.turnId,
						stepId: event.stepId,
						title: event.title,
						reason: event.reason,
						reviewExplanation: event.reviewExplanation,
						at: event.at,
						...(event.policy ? { policy: event.policy } : {}),
						...(event.input === undefined ? {} : { input: event.input }),
						...(event.target ? { target: event.target } : {}),
					});
		return rows.flatMap((row) => {
			const request = announced.get(row.approval_id);
			if (!request) return [];
			return [{ ...request, ...approvalParties(host.turn(row.turn_id)) }];
		});
	}

	/**
	 * Changes this conversation proposed that still wait for a decision, so a
	 * new turn knows about them instead of proposing them again.
	 */
	async function loadPendingApprovals(
		scope: WorkspaceScope,
		conversationId: string,
		actorKind: ActorKind,
	): Promise<PendingApproval[]> {
		const rows = host.store.exec<ApprovalRow>(
			"SELECT * FROM approvals WHERE conversation_id = ? AND status = 'pending' ORDER BY rowid ASC LIMIT 50",
			conversationId,
		);
		if (rows.length === 0) return [];
		const data = host.dataPort(scope, actorKind);
		return Promise.all(
			rows.map(async (row) => {
				const staged = host.staged.get(row.approval_id);
				if (staged)
					return {
						action: suggestedBy(staged)
							? `${staged.title} (as suggestions in the document, for everyone who can open it)`
							: staged.title,
						staged: true,
					};
				const action = stepLabel(row.binding, row.method).label;
				if (row.binding === "accounts") return { action };
				const request = (JSON.parse(row.args) as unknown[])[0] as
					| { title?: unknown; name?: unknown; outputId?: unknown }
					| string
					| undefined;
				const target =
					typeof request === "string"
						? // A web page waiting to be read: its address.
							request.slice(0, 300)
						: typeof request?.title === "string"
							? request.title
							: row.binding === "apps" && typeof request?.name === "string"
								? request.name.slice(0, 120)
								: typeof request?.outputId === "string"
									? ((await data.getOutput(request.outputId).catch(() => null))
											?.title ?? null)
									: null;
				return { action, target };
			}),
		);
	}

	/** What became of the staged changes that no longer wait. */
	function reviewedChanges(conversationId: string): ReviewedChange[] {
		return host.staged
			.decided(conversationId, REVIEWED_CHANGES_LIMIT)
			.map((row) => {
				const inDocument =
					row.status === "applied" && row.kind === "output"
						? decidedWords((JSON.parse(row.state) as StagedOutputState).decided)
						: "";
				return {
					action: row.title,
					outcome: inDocument
						? `decided in the document. ${inDocument}`
						: (REVIEW_OUTCOME[row.status] ??
							"accepted; whether it was applied is not known"),
				};
			});
	}

	/** The newest pending approval in each active chat asked by this person. */
	function personChatApprovals(userId: string): WorkspaceChatApproval[] {
		const rows = host.store.exec<{
			approval_id: string;
			turn_id: string;
			conversation_id: string;
			conversation_title: string | null;
			pending_count: number;
		}>(
			`SELECT approval_id, turn_id, conversation_id, conversation_title, pending_count
			FROM (
				SELECT a.approval_id, a.turn_id, a.conversation_id, c.title AS conversation_title,
					count(*) OVER (PARTITION BY a.conversation_id) AS pending_count,
					row_number() OVER (PARTITION BY a.conversation_id ORDER BY a.rowid DESC) AS newest
				FROM approvals a
				JOIN turns t ON t.turn_id = a.turn_id
				JOIN conversations c ON c.id = a.conversation_id
				LEFT JOIN staged_changes s ON s.approval_id = a.approval_id
				WHERE a.status = 'pending' AND t.actor_kind = 'user' AND t.actor_id = ?
					AND c.archived_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)
			)
			WHERE newest = 1`,
			userId,
			new Date().toISOString(),
		);
		return rows.flatMap((row) => {
			const request = host.events
				.ofTurn(row.turn_id, "approval.requested")
				.find(
					(event) =>
						event.type === "approval.requested" &&
						event.approvalId === row.approval_id,
				);
			return request?.type === "approval.requested" && !request.automatic
				? [
						{
							conversationId: row.conversation_id,
							conversationTitle: row.conversation_title,
							approvalId: request.approvalId,
							title: request.title,
							at: request.at,
							count: row.pending_count,
						},
					]
				: [];
		});
	}

	return {
		waitingApprovals,
		loadPendingApprovals,
		reviewedChanges,
		personChatApprovals,
	};
}
