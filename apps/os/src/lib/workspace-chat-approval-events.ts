import type {
	WaitingApprovalSummary,
	WorkspaceChatLedgerEvent,
} from "./workspace-chat-protocol";
import type {
	ChatTurn,
	WaitingApproval,
	WorkspaceChatState,
} from "./workspace-chat-state";

export function foldWorkspaceApprovalEvent(
	state: WorkspaceChatState,
	event: WorkspaceChatLedgerEvent,
): WorkspaceChatState {
	// The object's hello counted the waiting changes up to `usageCursor`;
	// only a later event moves a count, so a replay never counts one twice.
	if (
		(event.type === "approval.requested" ||
			event.type === "approval.decided") &&
		// A change that applies at once was never waiting.
		!event.automatic &&
		state.usageCursor !== null &&
		event.seq > state.usageCursor
	) {
		const change = event.type === "approval.requested" ? 1 : -1;
		state = {
			...state,
			conversations: state.conversations.map((row) =>
				row.id === event.conversationId
					? {
							...row,
							pendingApprovals: Math.max(
								0,
								(row.pendingApprovals ?? 0) + change,
							),
						}
					: row,
			),
		};
	}
	return foldWaiting(state, event);
}

export function applyApprovalTurnEvent(
	state: WorkspaceChatState,
	event: Extract<
		WorkspaceChatLedgerEvent,
		{ type: `approval.${string}` | "tedi_approval.requested" }
	>,
	place: (
		turnId: string,
	) => (patch: (turn: ChatTurn) => ChatTurn) => ChatTurn[],
) {
	let { turns, approvalDecisions, approvalExecutions } = state;
	switch (event.type) {
		case "tedi_approval.requested":
			turns = place(event.turnId)((turn) =>
				turn.tediApprovals?.some(
					(request) => request.approvalId === event.approvalId,
				)
					? turn
					: {
							...turn,
							tediApprovals: [
								...(turn.tediApprovals ?? []),
								{
									approvalId: event.approvalId,
									tediId: event.tediId,
									tool: event.tool,
									description: event.description,
									url: event.url,
								},
							],
						},
			);
			break;
		case "approval.requested":
			turns = place(event.turnId)((turn) =>
				turn.approvals.some(
					(approval) => approval.approvalId === event.approvalId,
				)
					? turn
					: {
							...turn,
							approvals: [
								...turn.approvals,
								{
									approvalId: event.approvalId,
									stepId: event.stepId,
									title: event.title,
									reason: event.reason,
									reviewExplanation: event.reviewExplanation,
									policy: event.policy,
									input: event.input,
									requestedAt: event.at,
									target: event.target,
									requester: event.requester,
									actingTediId: event.actingTediId,
									...(event.approveAllInTurn ? { approveAllInTurn: true } : {}),
									...(event.canAlwaysAllowCommand
										? { canAlwaysAllowCommand: true }
										: {}),
									...(event.staged ? { staged: event.staged } : {}),
									// A change that applies at once never waits for a person,
									// even before its decision arrives.
									...(event.automatic
										? { decision: "approve" as const, automatic: true }
										: { decision: null }),
									...approvalDecisions[event.approvalId],
									execution: approvalExecutions[event.approvalId],
								},
							],
						},
			);
			break;
		case "approval.decided":
			approvalDecisions = {
				...approvalDecisions,
				[event.approvalId]: {
					decision: event.decision,
					decidedBy: event.by,
					decidedAt: event.at,
					decidedSeq: event.seq,
					...(event.automatic ? { automatic: true } : {}),
					...(event.expired ? { expired: true } : {}),
					...(event.withdrawn ? { withdrawn: true } : {}),
					...(event.dependsOnRejected ? { dependsOnRejected: true } : {}),
				},
			};
			turns = turns.map((turn) => ({
				...turn,
				approvals: turn.approvals.map((approval) =>
					approval.approvalId === event.approvalId
						? {
								...approval,
								decision: event.decision,
								decidedBy: event.by,
								decidedAt: event.at,
								decidedSeq: event.seq,
								...(event.automatic ? { automatic: true } : {}),
								...(event.expired ? { expired: true } : {}),
								...(event.withdrawn ? { withdrawn: true } : {}),
								...(event.dependsOnRejected ? { dependsOnRejected: true } : {}),
							}
						: approval,
				),
			}));
			break;
		case "approval.restaged":
			turns = turns.map((turn) => ({
				...turn,
				...(turn.turnId === event.turnId
					? {
							restaged: true,
							steps: turn.steps.map((step) =>
								step.stepId === event.stepId
									? { ...step, prepared: true }
									: step,
							),
						}
					: {}),
				approvals: turn.approvals.map((approval) =>
					approval.approvalId === event.approvalId
						? {
								...approval,
								title: event.title,
								input: event.input,
								staged: event.staged,
							}
						: approval,
				),
			}));
			break;
		case "approval.executed": {
			const execution = {
				status: event.status,
				error: event.error,
				...(event.output ? { output: event.output } : {}),
				...(event.undoFileAction ? { undoFileAction: true as const } : {}),
				...(event.folderChange ? { folderChange: event.folderChange } : {}),
				...(event.app ? { app: event.app } : {}),
				...(event.change ? { change: event.change } : {}),
			};
			approvalExecutions = {
				...approvalExecutions,
				[event.approvalId]: execution,
			};
			turns = turns.map((turn) => ({
				...turn,
				approvals: turn.approvals.map((approval) =>
					approval.approvalId === event.approvalId
						? { ...approval, execution }
						: approval,
				),
			}));
			break;
		}
	}
	return { turns, approvalDecisions, approvalExecutions };
}

/**
 * Keeps the workspace's waiting requests current. The object's hello lists
 * them up to `usageCursor`; only a later event adds one, so a replay or an
 * older history page never brings back a request that was already decided.
 */
function foldWaiting(
	state: WorkspaceChatState,
	event: WorkspaceChatLedgerEvent,
): WorkspaceChatState {
	if (event.type === "approval.decided") {
		return state.waiting.some((item) => item.approvalId === event.approvalId)
			? {
					...state,
					waiting: state.waiting.filter(
						(item) => item.approvalId !== event.approvalId,
					),
				}
			: state;
	}
	if (
		event.type !== "approval.requested" ||
		// A change that applies at once was never waiting.
		event.automatic ||
		(state.usageCursor !== null && event.seq <= state.usageCursor) ||
		state.approvalDecisions[event.approvalId] ||
		state.waiting.some((item) => item.approvalId === event.approvalId)
	)
		return state;
	return {
		...state,
		waiting: [
			...state.waiting,
			waitingApproval({
				approvalId: event.approvalId,
				conversationId: event.conversationId,
				turnId: event.turnId,
				stepId: event.stepId,
				title: event.title,
				reason: event.reason,
				reviewExplanation: event.reviewExplanation,
				policy: event.policy,
				input: event.input,
				target: event.target,
				requester: event.requester,
				actingTediId: event.actingTediId,
				at: event.at,
			}),
		],
	};
}

function waitingApproval(summary: WaitingApprovalSummary): WaitingApproval {
	return {
		approvalId: summary.approvalId,
		conversationId: summary.conversationId,
		stepId: summary.stepId,
		title: summary.title,
		reason: summary.reason,
		reviewExplanation: summary.reviewExplanation,
		policy: summary.policy,
		input: summary.input,
		requestedAt: summary.at,
		target: summary.target,
		requester: summary.requester,
		actingTediId: summary.actingTediId,
		decision: null,
	};
}

/** The object's hello: everything waiting in the workspace right now. */
export function setWaitingApprovals(
	state: WorkspaceChatState,
	waiting: readonly WaitingApprovalSummary[],
): WorkspaceChatState {
	return { ...state, waiting: waiting.map(waitingApproval) };
}
