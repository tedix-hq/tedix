import { recordDelegationFyi } from "@tedix/db/queries/work-items/delegation-autonomy";
import { type BaseContext } from "../../orpc";
import {
	parseApprovedHomeDelegationResumeScope,
	recordApprovedHomeDelegationResumeStopOutcome,
} from "@tedix/db/queries/kernel-home-delegation-resume-dispatch";
import {
	errorMessage,
	nonNullRecord,
	nowIso,
	withTimeout,
} from "../kernel/runtime-shared";
import { requestRunAbort } from "../../../kernel/runtime-submission-bridge";
import { kernelChildStopper } from "./delegation-runners";
import type { DelegationApprovalInput } from "./delegation-approval-load";
import type { DelegationApprovalDecision } from "./delegation-approval-decide";

export async function stopCanceledAcknowledgedChild(
	context: BaseContext,
	scope: NonNullable<ReturnType<typeof parseApprovedHomeDelegationResumeScope>>,
	actualChildRunId: string,
	childConversationId: string | null,
) {
	if (actualChildRunId !== scope.expectedChildRunId) return;
	const stopAttemptId = crypto.randomUUID();
	const proof = { ...scope, stopAttemptId };
	if (
		!(await recordApprovedHomeDelegationResumeStopOutcome(context.db, {
			...proof,
			outcome: "attempted",
			now: nowIso(),
		}))
	)
		return;
	await requestRunAbort(context.db, {
		organizationId: scope.organizationId,
		runId: actualChildRunId,
		reason: "Parent Home run canceled before the child acknowledgement",
	});
	const stop = kernelChildStopper({
		context,
		organizationId: scope.organizationId,
		delegatedTediId: scope.targetTediId,
		childRunId: actualChildRunId,
		childConversationId,
		reason: "Parent Home run canceled by operator",
	});
	context.waitUntil?.(
		stop
			.then(
				(result) =>
					recordApprovedHomeDelegationResumeStopOutcome(context.db, {
						...proof,
						outcome:
							result.outcome === "succeeded"
								? "succeeded"
								: result.outcome === "failed"
									? "failed"
									: "unknown",
						error: result.error,
						now: nowIso(),
					}),
				(error) =>
					recordApprovedHomeDelegationResumeStopOutcome(context.db, {
						...proof,
						outcome: "unknown",
						error: errorMessage(error),
						now: nowIso(),
					}),
			)
			.then(() => undefined)
			.catch((error) =>
				console.warn(
					"[kernelRuntime] child stop receipt unavailable",
					errorMessage(error),
				),
			),
	);
	try {
		await withTimeout(stop, 3000, "Canceled Home child stop");
	} catch (error) {
		await recordApprovedHomeDelegationResumeStopOutcome(context.db, {
			...proof,
			outcome: "unknown",
			error: errorMessage(error),
			now: nowIso(),
		});
	}
}

export async function recordPolicyFyi(
	context: BaseContext,
	input: DelegationApprovalInput,
	{ pending, resolvedAt }: DelegationApprovalDecision,
	sourceContent: string,
	workItemId: string | null,
	childRunId: string,
	outcome: string,
) {
	if (input.resolvedBy?.type !== "policy" || !workItemId) return;
	await recordDelegationFyi(context.db, {
		orgId: input.organizationId,
		workItemId,
		at: resolvedAt,
		fyi: {
			classId: `delegation:${nonNullRecord(pending.metadata.kernelRoute)?.effortClass ?? "unknown"}`,
			homeRunId: input.run.id,
			childRunId,
			tediId: pending.targetTediId,
			tediName: String(pending.workOrder.targetTediLabel ?? "tedi"),
			task: String(pending.workOrder.objective ?? sourceContent),
			outcome,
		},
	});
}
