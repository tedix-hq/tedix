import { runAskedChat } from "../../../services/asked-chat";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { approvalDecision } from "@tedix/api-contract/utils/approval-decision";
import { grantConversationSessionPolicy } from "@tedix/db/queries/conversation-session-policies";
import { delegationSessionScopeKey } from "../kernel/session-policy";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import {
	agentReviewIsPending,
	readHomeDelegationAgentReview,
} from "../kernel/delegation-approver";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import {
	errorMessage,
	nonNullRecord,
	resolveOrganizationId,
} from "../kernel/runtime-shared";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { homeWorkstationAttachPayload } from "../kernel/workstation-attach";
import {
	observedLearningEventId,
	recordObservedLearningInteraction,
} from "../../../services/learning-interaction-recorder";
import { parseCodemodeExecuteWritePayload } from "@tedix/api-contract/schemas/codemode-execute-write";
import { parseHomeToolWritePayload } from "../kernel/write-executor-owner-tool";
import { readOptionalHomePlanFromRun } from "../kernel/home-plan";
import { authed } from "./procedures";
import { respondDurableCodemodeApprovalCore } from "./durable-codemode-approval";
import { kernelDelegationRecommendationFromRun } from "./delegation-work-order";
import { rejectKernelPlanAssignmentsCore } from "./home-plan-reject";
import {
	respondKernelToolWriteApprovalCore,
	respondKernelWorkstationAttachApprovalCore,
} from "./approval-responses";
import { approveHomePlanAssignmentsCore } from "./home-plan-approval";
import { respondKernelDelegationRecommendationApprovalCore } from "./delegation-recommendation-approval";
import { assertHomeDelegationOperatorAuthority } from "./run-steering-routes";
import { optionalString } from "@tedix/worker-kit/text";

export const respondApprovalRoute = authed.respondApproval
	.use(AUTHZ.osApprove)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const existingRun = await getKernelRuntimeRun(context.db, {
			id: input.runId,
			organizationId,
		});
		if (!existingRun) {
			throw createError(ErrorCodes.NOT_FOUND, "Home run not found");
		}
		// Whoever may approve decides a run asked in a person's private chat too;
		// they see the request, not the chat.
		if (!runAskedChat(existingRun.metadata))
			await ensureHomeConversationAccess(context, {
				conversationId: existingRun.conversationId,
				organizationId,
				required: "edit",
			});
		if (input.resumeOnly === true) {
			await assertHomeDelegationOperatorAuthority(context, organizationId);
			const { resumeRecordedHomeDelegationApproval } =
				await import("./delegation-approval-resume");
			const continuation = resumeRecordedHomeDelegationApproval(
				context,
				input,
				existingRun,
			);
			context.waitUntil?.(
				continuation.then(
					() => undefined,
					() => undefined,
				),
			);
			return continuation;
		}
		const recommendation = approvalDecision({
			actionType: "home_request",
			review: { intent: "home_request" },
		});
		if (
			input.delegateRecommendation &&
			input.decision !==
				(recommendation.recommendation === "approved" ? "approve" : "reject")
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The delegated decision must match the current recommendation.",
			);
		}
		if (input.delegateRecommendation)
			input.note =
				`Decide for me: ${recommendation.reason}${input.note ? ` ${input.note}` : ""}`.slice(
					0,
					2000,
				);
		const recordDecision = async (target: string) => {
			await recordObservedLearningInteraction(context, {
				organizationId,
				clientEventId: await observedLearningEventId(
					"kernel-approval",
					input.runId,
					target,
					input.decision,
					[...(input.assignmentIds ?? [])].sort().join(","),
				),
				signalClass: "governance",
				eventKind: input.decision === "approve" ? "accepted" : "rejected",
				surface: "kernel",
				issueKey: `kernel-approval:${target}`,
				targetType: target,
				targetId: input.runId,
				threadId: existingRun.conversationId,
				runId: input.runId,
				metadata: {
					decision: input.decision,
					hadNote: Boolean(input.note),
					delegatedRecommendation: input.delegateRecommendation === true,
					...(input.delegateRecommendation
						? { recommendationReason: recommendation.reason }
						: {}),
				},
			});
		};

		// Target 1 — write-action card: the run's metadata carries the
		// deterministic approval id (turn-work.ts parked the run
		// requires_approval) and the approval payload is kind
		// "home_tool_write". Resolution goes through the SAME canonical
		// latch + settle path as tediApprovals.resolve.
		const runMetadata = nonNullRecord(existingRun.metadata) ?? {};
		const approvalRequestId = optionalString(runMetadata.approvalRequestId);
		const approval = approvalRequestId
			? await getApprovalRequestById(context.db, approvalRequestId)
			: undefined;
		// A tedi never decides an approval the kernel parked for a person: it
		// would be approving its own request. Same rule as cognitiveRuntime.approve
		// and the held-delegation path below; tedis decide through the Work
		// approval plane.
		if (approval && (context.authType === "tedi" || context.tediId)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Tedis decide Home approvals through the Work approval plane, not respondApproval",
			);
		}
		const codemodeApproval = approval
			? parseCodemodeExecuteWritePayload(approval.payload)
			: null;
		if (
			input.edits &&
			Object.keys(input.edits).length &&
			(!approval || !parseHomeToolWritePayload(approval.payload))
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Changes are only supported for Home tool-write approvals",
			);
		}
		if (approval && codemodeApproval?.executionMode === "durable_call") {
			const result = await respondDurableCodemodeApprovalCore(context, {
				approval,
				decision: input.decision,
				note: input.note,
				organizationId,
				payload: codemodeApproval,
				run: existingRun,
			});
			await recordDecision("durable_codemode_call");
			return result;
		}
		if (approval && parseHomeToolWritePayload(approval.payload)) {
			const result = await respondKernelToolWriteApprovalCore(context, {
				approval,
				decision: input.decision,
				edits: input.edits,
				delegateRecommendation: input.delegateRecommendation,
				note: input.note,
				organizationId,
				run: existingRun,
			});
			await recordDecision("home_tool_write");
			return result;
		}
		// Target 2 — workstation attachment and delegation work orders. The run still
		// resolves by homeRunId; the raw approval id stays server-side.
		if (approval && homeWorkstationAttachPayload(approval.payload)) {
			const result = await respondKernelWorkstationAttachApprovalCore(context, {
				approval,
				decision: input.decision,
				note: input.note,
				organizationId,
				run: existingRun,
			});
			await recordDecision("workstation_attachment");
			return result;
		}
		const pendingDelegation = approval
			? null
			: kernelDelegationRecommendationFromRun(existingRun);
		if (pendingDelegation) {
			await assertHomeDelegationOperatorAuthority(context, organizationId);
			const agentReview = readHomeDelegationAgentReview(
				pendingDelegation.delegation,
			);
			// The org's approval tedi is deciding: the operator may still reject
			// (withdraw) the delegation, but not race an approval past it.
			if (input.decision === "approve" && agentReviewIsPending(agentReview)) {
				throw createError(
					ErrorCodes.CONFLICT,
					`Home run ${input.runId} is awaiting ${agentReview?.approverTediLabel ?? "the designated approval tedi"}'s decision until ${agentReview?.expiresAt}; you can reject it now or decide after the approver declines or the review expires.`,
				);
			}
			// The approval latches, promotes Work and dispatches in sequence. A
			// browser that navigates away mid-request cancels the invocation,
			// which once left the Attempt admitted and the card unresolved; keep
			// the invocation alive until the dispatch settles either way.
			const resolution = respondKernelDelegationRecommendationApprovalCore(
				context,
				{
					decision: input.decision,
					note: input.note,
					organizationId,
					run: existingRun,
				},
			);
			context.waitUntil?.(
				resolution.then(
					() => undefined,
					() => undefined,
				),
			);
			const result = await resolution;
			// "Always allow this session": keep the operator's decision for this
			// target for the rest of the conversation. Recorded only after the
			// approval itself settled, and never fatal to the approval.
			if (input.decision === "approve" && input.rememberForSession) {
				const subject = context.descopeUserId ?? context.user?.sub ?? null;
				if (subject) {
					await grantConversationSessionPolicy(context.db, {
						organizationId,
						conversationId: existingRun.conversationId,
						scopeKey: delegationSessionScopeKey(pendingDelegation.targetTediId),
						grantedByType: "user",
						grantedById: subject,
						reason:
							optionalString(
								nonNullRecord(pendingDelegation.delegation.decision)?.reason,
							) ?? null,
					}).catch((error) =>
						console.warn(
							"[kernelRuntime] session allow for held Home delegation not recorded",
							errorMessage(error),
						),
					);
				}
			}
			if (agentReview?.workItemId && agentReview.status !== "approved") {
				// The operator decided instead: retire the held review item so it
				// cannot be admitted by a late approver decision.
				await cancelWorkItem(context.db, {
					orgId: organizationId,
					workItemId: agentReview.workItemId,
					actor: { type: "system", id: "home" },
					reason: "The operator resolved the held Home delegation",
				}).catch((error) =>
					console.warn(
						"[kernelRuntime] held Home delegation review cancel failed",
						errorMessage(error),
					),
				);
			}
			await recordDecision("delegation_recommendation");
			return result;
		}

		// Target 3 — proposed Home plan assignments.
		const homePlan = readOptionalHomePlanFromRun(existingRun);
		const hasProposedAssignments = Boolean(
			homePlan?.assignments.some(
				(assignment) => assignment.status === "proposed",
			),
		);
		const rejectsExplicitAssignments =
			!approval && input.decision === "reject" && input.assignmentIds?.length;
		if (homePlan && (hasProposedAssignments || rejectsExplicitAssignments)) {
			if (input.decision === "reject") {
				const result = await rejectKernelPlanAssignmentsCore(context, {
					organizationId,
					homeRunId: input.runId,
					assignmentIds: input.assignmentIds,
					note: input.note,
				});
				await recordDecision("home_plan");
				return result;
			}
			const result = await approveHomePlanAssignmentsCore(context, {
				organizationId,
				homeRunId: input.runId,
				assignmentIds: input.assignmentIds,
				dispatch: true,
				approvalNote: input.note,
			});
			await recordDecision("home_plan");
			return result;
		}

		// Neither target — name what the run is actually waiting on.
		if (approval) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Home run ${input.runId} is waiting on a "${approval.actionType}" approval (request ${approval.id}, status "${approval.status}"), not a supported Home approval target.`,
			);
		}
		if (homePlan) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Home run ${input.runId} has a Home plan with no proposed assignments left (plan status "${homePlan.status}") — there is nothing pending to ${input.decision}.`,
			);
		}
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Home run ${input.runId} (status "${existingRun.status}") is not waiting on an approval: no write-action approval card, workstation attachment, delegation approval, or proposed Home plan assignments.`,
		);
	});
