import { ErrorCodes, createError } from "../../orpc";
import { homeRequestingPerson } from "../kernel/delegation-request-context";
import { createDelegationWorkItem } from "../kernel/delegation-work-item";
import { buildDelegationWorkOrder } from "../kernel/delegation-work-order";
import { workstationAttachWorkOrder } from "../kernel/workstation-attach";
import { stringFromPayload } from "../kernel/runtime-shared";
import type { BaseContext } from "../../context";
import type {
	MessageScope,
	ParsedHomeMessageInput,
	PreparedHomeMessage,
} from "./message-input-checks";
import type { MessageTargetRouting } from "./message-target-routing";
import type { MessageGovernance } from "./message-governance";

export async function prepareMessageDelegation(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{ organizationId, conversationId, runId, createdAt }: MessageScope,
	{
		delegateTarget,
		isolateDelegation,
		workstationAttach,
		pickedByPerson,
		childRunId,
		approvalRequestId,
	}: MessageTargetRouting,
	{ metadata, turnContent, kernelCorrection }: PreparedHomeMessage,
	{
		homePlan,
		governancePolicy,
		kernelEligible,
		requestedDelegationWorkItemId,
		autoApprovedAttach,
		workstationDispatchNow,
		workstationIdentity,
		workstationChildRunId,
		directExecutionRequirement,
	}: MessageGovernance,
) {
	// Work-Item auto-tracking (HYBRID, step 1): eager-create + claim the
	// Work Item for a DIRECT delegation, keyed to the child run id. Only the
	// direct isolate-delegate branch — the plan path (homePlan != null) is
	// owned by approvePlanAssignments, which the `!homePlan` guard separates
	// from this. Auto-created tracking is fail-soft; an explicit canonical
	// item request is checked below and fails closed before dispatch.
	const isAgentRunEndedNotice =
		context.authType === "service-binding" && metadata.agentRunEnded === true;
	const delegationWorkItemId =
		input.delegateToTediId &&
		!isAgentRunEndedNotice &&
		!homePlan &&
		(isolateDelegation ? childRunId : workstationChildRunId)
			? await createDelegationWorkItem(context, {
					autonomyClass: governancePolicy?.autonomy
						? "delegation:embodied"
						: undefined,
					assigneeTediId: input.delegateToTediId,
					childRunId: (isolateDelegation
						? childRunId
						: workstationIdentity?.runtimeRunId)!,
					content: turnContent,
					conversationId,
					createdAt,
					executionRequirement: directExecutionRequirement,
					homeRunId: runId,
					organizationId,
					objectiveId: stringFromPayload(metadata.objectiveId),
					// The person who picked the tedi sent this exact request, so
					// sensitive wording does not stop the Work from starting.
					...(pickedByPerson
						? {
								riskApprovedBy: await homeRequestingPerson(
									context,
									organizationId,
								),
							}
						: {}),
					workItemId: requestedDelegationWorkItemId,
				})
			: null;
	if (requestedDelegationWorkItemId && !delegationWorkItemId) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Work Item ${requestedDelegationWorkItemId} is unavailable for this delegation`,
		);
	}
	const runtimeMetadata = {
		source: "kernelRuntime.enqueueMessage",
		subject: "home",
		executionPolicy: input.executionPolicy,
		executionRequirement: directExecutionRequirement,
		// Step 2 — linkage: stamp the Work Item id so reconcile can resolve it
		// from the run/runtime metadata fast path (fallback = sourceIntentId).
		...(delegationWorkItemId
			? {
					workItemId: delegationWorkItemId,
				}
			: {}),
		delegation: workstationAttach
			? "workstation_attach"
			: input.delegateToTediId
				? "explicit"
				: homePlan
					? "planned"
					: "none",
		childRunId,
		homePlanId: homePlan?.id,
		...(workstationAttach && autoApprovedAttach
			? {
					dispatch: workstationDispatchNow
						? "certified-workstation-attach-initiated"
						: "certified-workstation-attach-pending",
				}
			: {}),
		...metadata,
		...(kernelCorrection
			? {
					kernelCorrection,
				}
			: {}),
	};
	const directDelegationWorkOrder =
		isolateDelegation && input.delegateToTediId
			? buildDelegationWorkOrder({
					route: {
						routeKind: "delegate_tedi",
						rationale: "Operator-directed delegation",
						risk: "low",
						confidence: 1,
						effortClass: "embodied",
						answer: null,
						targetTediId: input.delegateToTediId,
						targetTediLabel: delegateTarget?.slug ?? "the selected tedi",
						targetActivityId: null,
						plannedToolIds: [],
						toolIntent: null,
						workflowHint: null,
						clarifyingQuestion: null,
						evidenceExpectation: null,
					},
					card: null,
					userContent: turnContent,
					executionRequirement: directExecutionRequirement,
					verifyCommand: input.verifyCommand ?? null,
					// `tedix ask --require-code-proof` rides in as turn metadata; it
					// is the coding signal for the coding tool guidance.
					requiredProofKind:
						metadata.requiredProofKind === "code" ? "code" : null,
				})
			: null;
	const delegationWorkOrderBase =
		workstationAttach && input.delegateToTediId && approvalRequestId
			? workstationAttachWorkOrder({
					approvalRequestId,
					content: turnContent,
					delegateToTediId: input.delegateToTediId,
					runId,
					workItemId: delegationWorkItemId,
					verifyCommand: input.verifyCommand ?? null,
					executionRequirement: directExecutionRequirement,
				})
			: directDelegationWorkOrder;
	// Auto-approved attachments land in the SAME state the human-approve path
	// produces (resolveDelegationWorkOrder): work order waiting certified
	// dispatch, run queued.
	const delegationWorkOrder = delegationWorkOrderBase
		? autoApprovedAttach
			? {
					...delegationWorkOrderBase,
					status: "approved_waiting_certified_dispatch",
				}
			: delegationWorkOrderBase
		: null;
	const initialRunStatus = workstationAttach
		? autoApprovedAttach
			? "queued"
			: "requires_approval"
		: input.delegateToTediId
			? "queued"
			: kernelEligible
				? // Persisted before the kernel runs; patched to "completed" (with
					// kernelRoute/kernelEvidence) by the protected kernel work below.
					"running"
				: "completed";
	// Operator-directed delegation (`input.delegateToTediId` set) never runs
	// the kernel route planner (`kernelEligible = !delegateToTediId`), and the
	// only route writer-back is gated `WHERE status="running"` — but a directed
	// run is `queued`, so its `kernelRoute` would stay null forever and the Tedix OS
	// rail decision chip would never render. Synthesize the route the operator's
	// explicit choice implies (full-confidence delegate, `source:"explicit"`).
	// MUST stay gated on `delegateToTediId`: the shared insert below is also hit
	// by kernel-eligible `running` turns (route written later) and
	// `homePlan`/`completed` turns (no route) — an unconditional stamp would
	// forge a route on those.
	const directedKernelRoute = input.delegateToTediId
		? {
				routeKind: "delegate_tedi",
				source: "explicit",
				confidence: 1,
				risk: "low",
				rationale: "Operator-directed delegation",
			}
		: null;
	return {
		isAgentRunEndedNotice,
		delegationWorkItemId,
		runtimeMetadata,
		delegationWorkOrder,
		initialRunStatus,
		directedKernelRoute,
	} as const;
}

export type MessageDirectDelegation = Awaited<
	ReturnType<typeof prepareMessageDelegation>
>;
