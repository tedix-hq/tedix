import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type {
	HomePlan,
	HomePlanAssignmentApprovalResult,
} from "@tedix/api-contract/schemas/kernel-runtime";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { homeRunStatusFromPlanStatus } from "../kernel/home-plan";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import {
	homeRunProgress,
	nonNullRecord,
	nowIso,
} from "../kernel/runtime-shared";
import { readKernelPlanFromRun } from "./policy-normalization";

// Reject proposed Home plan assignments: cancel their Work Items + mark the
// plan/run canceled. Shared by respondApproval (decision: "reject" on a plan
// target).
export type HomePlanAssignmentsCoreResult = {
	run: HomeRun;
	homePlan: HomePlan;
	assignments: HomePlanAssignmentApprovalResult[];
};

export async function rejectKernelPlanAssignmentsCore(
	context: BaseContext,
	input: {
		organizationId: string;
		homeRunId: string;
		assignmentIds?: string[];
		note?: string;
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
	const selectedIds = new Set(
		input.assignmentIds?.length
			? input.assignmentIds
			: existingPlan.assignments
					.filter((assignment) => assignment.status === "proposed")
					.map((assignment) => assignment.id),
	);
	const selectedAssignments = existingPlan.assignments.filter((assignment) =>
		selectedIds.has(assignment.id),
	);
	if (selectedAssignments.length === 0) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"No proposed Home plan assignments matched the rejection request",
		);
	}
	const rejectedAt = nowIso();
	const rejectedIds = new Set(
		selectedAssignments.map((assignment) => assignment.id),
	);
	const assignmentResults: HomePlanAssignmentApprovalResult[] = [];
	for (const assignment of selectedAssignments) {
		if (assignment.workItemId) {
			await cancelWorkItem(context.db, {
				orgId: organizationId,
				workItemId: assignment.workItemId,
				actor: { type: "system", id: "home" },
				reason: input.note ?? "Home plan assignment rejected",
				cancelledAt: rejectedAt,
			});
			await addWorkItemComment(context.db, {
				id: crypto.randomUUID(),
				workItemId: assignment.workItemId,
				orgId: organizationId,
				authorType: "system",
				authorId: "home",
				body: `Home rejected ${assignment.ownerLabel} for this assignment on plan ${existingPlan.id}.`,
				metadata: {
					note: input.note ?? null,
					assignmentId: assignment.id,
					homePlanId: existingPlan.id,
					homeRunId: input.homeRunId,
				},
				createdAt: rejectedAt,
			});
		}
		assignmentResults.push({
			assignmentId: assignment.id,
			ownerTediId: assignment.ownerTediId,
			status: "canceled",
			workItemId: assignment.workItemId ?? "",
			childRunId: assignment.childRunId ?? null,
			childConversationId: assignment.childConversationId ?? null,
		});
	}
	const nextPlan: HomePlan = {
		...existingPlan,
		assignments: existingPlan.assignments.map((assignment) =>
			rejectedIds.has(assignment.id)
				? {
						...assignment,
						status: "canceled",
						error: null,
					}
				: assignment,
		),
		status: "canceled",
	};
	const nextRunStatus = homeRunStatusFromPlanStatus(nextPlan.status);
	const nextProgress = homeRunProgress({
		eventCount: assignmentResults.length,
		status: nextRunStatus,
	});
	const existingMetadata = nonNullRecord(existingRun.metadata) ?? {};
	const nextMetadata = {
		...existingMetadata,
		homePlan: nextPlan,
		homePlanRejectedAt: rejectedAt,
		homePlanRejectionNote: input.note ?? null,
		progress: nextProgress,
	};
	await updateKernelRuntimeRunForOrg(context.db, {
		id: input.homeRunId,
		organizationId: input.organizationId,
		patch: {
			status: nextRunStatus,
			progressValue: nextProgress.current,
			progressLabel: nextProgress.label,
			progressDetail: nextProgress.detail,
			latestEventKind: "decision.recorded",
			latestEventAt: rejectedAt,
			preview: `Rejected ${assignmentResults.length} Home plan assignment${assignmentResults.length === 1 ? "" : "s"}.`,
			completedAt: rejectedAt,
			updatedAt: rejectedAt,
			metadata: nextMetadata,
		},
	});
	await insertKernelRuntimeEvent(context, {
		id: [
			"home",
			organizationId,
			"event",
			"home.plan.rejected",
			existingRun.conversationId,
			input.homeRunId,
			rejectedAt,
		].join(":"),
		organizationId,
		kind: "decision.recorded",
		conversationId: existingRun.conversationId,
		runId: input.homeRunId,
		payload: {
			action: "home.plan.rejected",
			assignments: assignmentResults,
			homePlan: nextPlan,
			status: nextPlan.status,
		},
		runtimeMetadata: {
			source: "kernelRuntime.respondApproval",
			homePlanId: nextPlan.id,
		},
		createdAt: rejectedAt,
	});
	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: input.homeRunId,
		organizationId: input.organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? existingRun),
		homePlan: nextPlan,
		assignments: assignmentResults,
	};
}
