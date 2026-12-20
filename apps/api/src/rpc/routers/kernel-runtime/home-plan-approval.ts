import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import type {
	HomePlan,
	HomePlanAssignmentApprovalResult,
} from "@tedix/api-contract/schemas/kernel-runtime";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import { queryWorkItemBlockers } from "@tedix/db/queries/work-items/relations";
import { approvedHomePlanStatus } from "../kernel/home-plan";
import {
	errorMessage,
	homeRunProgress,
	isTerminalBlockerStatus,
	nonNullRecord,
	nowIso,
	predictAgentRunId,
} from "../kernel/runtime-shared";
import { homePlanAssignmentDispatchContent } from "../kernel/plan-dispatch";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { kernelDelegateRunner } from "./delegation-runners";
import {
	assertHomePlanFanOutWithinCap,
	promoteHomePlanAssignments,
} from "./home-plan-assignment-promotion";
import { readKernelPlanFromRun } from "./policy-normalization";
import type { HomePlanAssignmentsCoreResult } from "./home-plan-reject";
import {
	admitWorkAttempt,
	startWorkItemAttempt,
	WORK_ATTEMPT_LEASE_TTL_MS,
} from "../work-items/attempt-admission";

// Approve proposed Home plan assignments: promote them into Work Items and
// optionally dispatch isolate child runs. Shared by approvePlanAssignments
// (approve_home_plan) and respondApproval (decision: "approve" on a plan
// target).
export async function approveHomePlanAssignmentsCore(
	context: BaseContext,
	input: {
		organizationId: string;
		homeRunId: string;
		assignmentIds?: string[];
		dispatch: boolean;
		approvalNote?: string;
	},
): Promise<HomePlanAssignmentsCoreResult> {
	const { organizationId } = input;
	const existingRun = await getKernelRuntimeRun(context.db, {
		id: input.homeRunId,
		organizationId,
	});
	if (!existingRun) {
		throw createError(ErrorCodes.NOT_FOUND, "Home run not found");
	}
	const existingPlan = readKernelPlanFromRun(existingRun);
	// Named ids may also pick an assignment left "approved" without a child run
	// (deferred by a blocker, or approved with dispatch off) so the operator can
	// re-approve it. Queued, failed, done and rejected assignments never re-run.
	const requestedIds = input.assignmentIds?.length
		? new Set(input.assignmentIds)
		: null;
	const selectedAssignments = existingPlan.assignments.filter((assignment) =>
		requestedIds
			? requestedIds.has(assignment.id) &&
				(assignment.status === "proposed" || assignment.status === "approved")
			: assignment.status === "proposed",
	);
	if (selectedAssignments.length === 0) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"No proposed Home plan assignments matched the approval request",
		);
	}

	if (input.dispatch) {
		await assertHomePlanFanOutWithinCap(
			context,
			organizationId,
			selectedAssignments.length,
		);
	}
	const approvedAt = nowIso();
	const existingRunMetadata = nonNullRecord(existingRun.metadata);
	const redriveInput = nonNullRecord(existingRunMetadata?.redriveInput);
	const sourceRequest =
		typeof redriveInput?.content === "string" ? redriveInput.content : null;
	const approvalResults: HomePlanAssignmentApprovalResult[] = [];
	const dispatches: Promise<unknown>[] = [];
	const assignmentResults = new Map<
		string,
		{
			childConversationId?: string | null;
			childRunId?: string | null;
			error?: string | null;
			status: HomePlan["assignments"][number]["status"];
			workItemId: string;
		}
	>();

	const created = await promoteHomePlanAssignments(context, {
		organizationId,
		homeRunId: input.homeRunId,
		conversationId: existingRun.conversationId,
		plan: existingPlan,
		selectedAssignments,
		dispatch: input.dispatch,
		approvalNote: input.approvalNote,
		approvedAt,
		sourceRequest,
	});
	for (const [index, { assignment, workItem }] of created.entries()) {
		// CROSS-TEDI BLOCKER GATE: before dispatching this assignment, check whether
		// its Work Item is blocked_by any other Work Item that is not yet terminal.
		// A non-terminal blocker DEFERS the dispatch — the Work Item is created and
		// approved, but no child run is minted. The operator must re-approve (or the
		// unblock watcher will surface it) once the blocker reaches a terminal state.
		// Fail-soft: a blocker-check error must NEVER break the dispatch loop; on
		// error we warn and fall through to normal dispatch.
		if (input.dispatch) {
			let pendingBlocker: {
				id: string;
				title: string;
				disposition: string;
			} | null = null;
			try {
				const blockers = await queryWorkItemBlockers(
					context.db,
					workItem.id,
					organizationId,
				);
				pendingBlocker =
					blockers.find((b) => !isTerminalBlockerStatus(b.disposition)) ?? null;
			} catch (error) {
				console.warn(
					"[kernelRuntime.approvePlanAssignments] blocker check failed (fail-soft, dispatching)",
					{
						workItemId: workItem.id,
						error: errorMessage(error),
					},
				);
				pendingBlocker = null;
			}
			if (pendingBlocker) {
				const reason = `waiting for ${pendingBlocker.title}`;
				await addWorkItemComment(context.db, {
					id: crypto.randomUUID(),
					workItemId: workItem.id,
					orgId: organizationId,
					authorType: "system",
					authorId: "home",
					body: `Dispatch deferred: ${reason} (blocker ${pendingBlocker.id} is ${pendingBlocker.disposition}). This assignment will not start until its blocker is completed or cancelled.`,
					metadata: {
						source: "kernelRuntime.approvePlanAssignments",
						assignmentId: assignment.id,
						blockerWorkItemId: pendingBlocker.id,
						blockerTitle: pendingBlocker.title,
						blockerDisposition: pendingBlocker.disposition,
						homePlanId: existingPlan.id,
						homeRunId: input.homeRunId,
					},
					createdAt: approvedAt,
				});
				// Keep the assignment status "approved" (operator-gated, not dispatched)
				// and surface the human-visible reason via `error`. No child run minted.
				assignmentResults.set(assignment.id, {
					childConversationId: null,
					childRunId: null,
					error: reason,
					status: "approved",
					workItemId: workItem.id,
				});
				approvalResults.push({
					assignmentId: assignment.id,
					ownerTediId: assignment.ownerTediId,
					status: "approved",
					workItemId: workItem.id,
					childRunId: null,
					childConversationId: null,
				});
				continue;
			}
		}
		const childClientRequestId = `${input.homeRunId}:plan:${index + 1}:delegate:${assignment.ownerTediId}`;
		const predictedChildRunId = input.dispatch
			? predictAgentRunId({
					clientRequestId: childClientRequestId,
					tediId: assignment.ownerTediId,
				})
			: null;
		assignmentResults.set(assignment.id, {
			childConversationId: input.dispatch ? "agent:main:main" : null,
			childRunId: predictedChildRunId,
			status: input.dispatch ? "queued" : "approved",
			workItemId: workItem.id,
		});
		approvalResults.push({
			assignmentId: assignment.id,
			ownerTediId: assignment.ownerTediId,
			status: input.dispatch ? "queued" : "approved",
			workItemId: workItem.id,
			childRunId: predictedChildRunId,
			childConversationId: input.dispatch ? "agent:main:main" : null,
		});
		if (input.dispatch) {
			// A failed admission marks only this assignment failed. Throwing here
			// would leave earlier children dispatched while the run row below is
			// never written, so a retry would dispatch them again.
			try {
				const admission = await admitWorkAttempt(context.db, {
					workItem,
					executor: { type: "tedi", id: assignment.ownerTediId },
					leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
					now: approvedAt,
				});
				await startWorkItemAttempt(context, {
					orgId: organizationId,
					workItemId: workItem.id,
					admissionId: admission.id,
					admission,
					executor: { type: "tedi", id: assignment.ownerTediId },
					runId: predictedChildRunId ?? childClientRequestId,
					startedAt: approvedAt,
					expiresAt: admission.expiresAt,
				});
			} catch (error) {
				const message = errorMessage(error);
				console.warn(
					"[kernelRuntime.approvePlanAssignments] attempt admission failed",
					message,
				);
				assignmentResults.set(assignment.id, {
					childConversationId: null,
					childRunId: null,
					error: message,
					status: "failed",
					workItemId: workItem.id,
				});
				continue;
			}
			const delegateWork = kernelDelegateRunner({
				context,
				childRunId: childClientRequestId,
				content: homePlanAssignmentDispatchContent({
					assignment,
					homeRunId: input.homeRunId,
					plan: existingPlan,
					sourceRequest,
					workItemId: workItem.id,
				}),
				delegateToTediId: assignment.ownerTediId,
				metadata: {
					source: "kernelRuntime.plan.approve",
					homeConversationId: existingRun.conversationId,
					homePlanId: existingPlan.id,
					homeRunId: input.homeRunId,
					homePlanAssignmentId: assignment.id,
					workItemId: workItem.id,
				},
			}).catch((error) => {
				const message = errorMessage(error);
				console.warn(
					"[kernelRuntime.approvePlanAssignments] child dispatch failed",
					message,
				);
				assignmentResults.set(assignment.id, {
					childConversationId: "agent:main:main",
					childRunId: predictedChildRunId,
					error: message,
					status: "failed",
					workItemId: workItem.id,
				});
			});
			// A serialized (write-bearing) fan-out is single-threaded by the synthetic
			// blocker chain written above, NOT by awaiting here: the blocker gate has
			// already deferred every member but the chain head, so at most one child
			// dispatches this turn and the unblock watcher advances the rest one at a
			// time. Awaiting the async enqueue would serialize nothing (it resolves at
			// queue time, not completion). Every dispatch — serialized or parallel —
			// collects here so the settle below drains them before persist (identical
			// dispatch-failure status on both paths).
			dispatches.push(delegateWork);
		}
	}

	// Dispatch-failure persistence parity: settle every dispatch BEFORE
	// building/persisting nextPlan. A thrown child dispatch runs its `.catch` above
	// (which mutates assignmentResults to status:"failed"), so a failed dispatch
	// persists "failed" regardless of whether the plan was serialized. Previously
	// the parallel path deferred settlement to a post-persist `context.waitUntil`,
	// so the run row was written with the optimistic "queued" status (and a
	// predicted childRunId that never settles) — divergent persisted state for the
	// same failure. Settlement here is bounded: delegateWork resolves when the child
	// turn is ENQUEUED (dispatchMode:"async"), not when the child finishes.
	if (dispatches.length > 0) {
		await Promise.all(dispatches);
	}

	// Reconcile the returned/event-payload assignment rows from the now-settled
	// assignmentResults so the API return value and the home.plan.approved event
	// agree with the persisted plan below (the `.catch` only mutates
	// assignmentResults; without this an approvalResult for a thrown dispatch would
	// still read "queued" while nextPlan reads "failed").
	for (const result of approvalResults) {
		const settled = assignmentResults.get(result.assignmentId);
		if (!settled) continue;
		result.status = settled.status;
		result.childRunId = settled.childRunId ?? null;
		result.childConversationId = settled.childConversationId ?? null;
		result.error = settled.error ?? null;
	}
	const dispatchedAt = input.dispatch ? nowIso() : null;
	const nextPlan: HomePlan = {
		...existingPlan,
		assignments: existingPlan.assignments.map((assignment) => {
			const result = assignmentResults.get(assignment.id);
			if (!result) return assignment;
			return {
				...assignment,
				approvedAt,
				childConversationId: result.childConversationId ?? null,
				childRunId: result.childRunId ?? null,
				dispatchedAt,
				error: result.error ?? null,
				status: result.status,
				workItemId: result.workItemId,
			};
		}),
		attentionRoutes: existingPlan.attentionRoutes.map((route) => {
			const matching = existingPlan.assignments.find(
				(assignment) =>
					assignment.ownerTediId === route.ownerTediId &&
					assignmentResults.has(assignment.id),
			);
			if (!matching) return route;
			return {
				...route,
				outcome: input.dispatch ? "dispatched" : "approved",
			};
		}),
		status: "approved",
	};
	nextPlan.status = approvedHomePlanStatus(nextPlan);
	const nextProgress = homeRunProgress({
		eventCount: approvalResults.length,
		status: input.dispatch ? "queued" : "requires_approval",
	});
	const existingMetadata = nonNullRecord(existingRun.metadata) ?? {};
	const nextMetadata = {
		...existingMetadata,
		homePlan: nextPlan,
		homePlanApprovedAt: approvedAt,
		homePlanApprovalNote: input.approvalNote ?? null,
		progress: nextProgress,
	};
	await updateKernelRuntimeRunForOrg(context.db, {
		id: input.homeRunId,
		organizationId,
		patch: {
			status: input.dispatch ? "queued" : "requires_approval",
			progressValue: nextProgress.current,
			progressLabel: nextProgress.label,
			progressDetail: nextProgress.detail,
			latestEventKind: input.dispatch ? "run.started" : "decision.recorded",
			latestEventAt: approvedAt,
			preview: `Approved ${approvalResults.length} Home plan assignment${approvalResults.length === 1 ? "" : "s"}.`,
			updatedAt: approvedAt,
			metadata: nextMetadata,
		},
	});
	await insertKernelRuntimeEvent(context, {
		id: [
			"home",
			organizationId,
			"event",
			"home.plan.approved",
			existingRun.conversationId,
			input.homeRunId,
			approvedAt,
		].join(":"),
		organizationId,
		kind: "decision.recorded",
		conversationId: existingRun.conversationId,
		runId: input.homeRunId,
		payload: {
			action: "home.plan.approved",
			assignments: approvalResults,
			dispatch: input.dispatch,
			homePlan: nextPlan,
			status: nextPlan.status,
		},
		runtimeMetadata: {
			source: "kernelRuntime.approvePlanAssignments",
			homePlanId: nextPlan.id,
		},
		createdAt: approvedAt,
	});

	// Dispatches were already settled above (before persist) so nextPlan and the
	// persisted run row reflect real dispatch outcomes; nothing to defer here.

	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: input.homeRunId,
		organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? existingRun),
		homePlan: nextPlan,
		assignments: approvalResults,
	};
}
