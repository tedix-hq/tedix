import type { KernelTurnStageTimings } from "../../../kernel/turn-stage-timings";
import type { KernelResult } from "./kernel-types";
import {
	delegationApprovalExpiry,
	dispatchTurnDelegation,
	requestHeldDelegationReview,
} from "./turn-delegation-helpers";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";
import { emitProgress } from "./turn-work-progress";

export async function runTurnDelegationPhase(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: {
		kernelResult: KernelResult | null;
		observeOnly: boolean;
		stageTimings: KernelTurnStageTimings;
		objectiveId: string | undefined;
		currentDelegationDepth: number;
		writeProposalActive: boolean;
		writeWillAutoResolve: boolean;
	},
) {
	const {
		kernelResult,
		observeOnly,
		objectiveId,
		writeProposalActive,
		writeWillAutoResolve,
	} = options;
	const routedDelegation =
		!observeOnly && kernelResult?.route?.routeKind === "delegate_tedi"
			? kernelResult.delegation
			: null;
	const heldDelegation =
		routedDelegation?.decision.mode === "needs_approval"
			? routedDelegation
			: null;
	const delegationApprovalActive = Boolean(heldDelegation);
	// Capacity-deferred runs queue without an approval card until a slot frees.
	const delegationDeferred = routedDelegation?.decision.mode === "deferred";
	const delegationAgentReview = heldDelegation
		? await requestHeldDelegationReview(
				deps,
				input,
				heldDelegation,
				kernelResult?.route,
				objectiveId,
			)
		: null;
	const agentReviewPending = delegationAgentReview?.status === "pending";
	const delegationApprovalExpiresAt = heldDelegation
		? delegationApprovalExpiry(deps.nowIso(), input.governancePolicy)
		: null;
	if (writeProposalActive || delegationApprovalActive) {
		emitProgress(
			deps,
			writeWillAutoResolve
				? "Auto-approving trusted write"
				: agentReviewPending
					? `Awaiting ${delegationAgentReview?.approverTediLabel ?? "approver"} decision`
					: "Awaiting approval",
		);
	}

	const dispatch = await dispatchTurnDelegation(deps, input, options);
	return {
		delegationApprovalActive,
		delegationDeferred,
		heldDelegation,
		delegationAgentReview,
		agentReviewPending,
		delegationApprovalExpiresAt,
		...dispatch,
	};
}
