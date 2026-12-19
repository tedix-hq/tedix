import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { persistTurnLedger } from "./turn-settle-ledger";
import type { TurnSettlementOptions } from "./turn-terminal-metadata";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";

export async function runTurnSettlementNotifications(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: TurnSettlementOptions,
	ledger: Awaited<ReturnType<typeof persistTurnLedger>>,
) {
	const { organizationId, runId, conversationId } = input;
	const { agentReviewPending, delegationAgentReview } = options.delegation;
	const { preparedAutoWrite, writeWillAutoResolve, writeApprovalRequestId } =
		options.write;
	const { fallbackRuleMatched, writeApprovalDecision } = ledger;
	let { writeAutoResolveResult } = ledger;
	// Wake the approval tedi only after the run parked: its decision resolves
	// against the requires_approval row.
	if (
		agentReviewPending &&
		delegationAgentReview?.proposalId &&
		deps.wakeDelegationAgentReview
	) {
		try {
			const wake = deps.wakeDelegationAgentReview({
				organizationId,
				proposalId: delegationAgentReview.proposalId,
			});
			if (wake) await wake;
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "delegation_agent_review_wake_failed",
				error: safeExceptionTopology(error),
			});
		}
	}
	// Trusted-write auto-resolve (after parking): the run is now requires_approval
	// and the approval.requested event has landed — the audit row exists. When the
	// write is policy-trusted+low-risk or session pre-authorized, settle it through
	// the same latch a human approval uses (resolvedBy:'policy'), executing the
	// stored call in-turn. Fail-soft: a null result leaves the row pending so a
	// human can still resolve it — the per-click tax is removed only on a clean
	// auto-resolution, never the audit trail.
	if (
		(!preparedAutoWrite || fallbackRuleMatched) &&
		writeWillAutoResolve &&
		writeApprovalRequestId &&
		writeApprovalDecision &&
		deps.autoResolveKernelWrite
	) {
		writeAutoResolveResult = await deps
			.autoResolveKernelWrite({
				approvalRequestId: writeApprovalRequestId,
				organizationId,
				runId,
				conversationId,
				decision: writeApprovalDecision,
			})
			.catch((error) => {
				console.warn({
					component: "kernel.turn_work",
					event: "write_auto_resolve_failed",
					error: safeExceptionTopology(error),
				});
				return null;
			});
	}
	return writeAutoResolveResult;
}
