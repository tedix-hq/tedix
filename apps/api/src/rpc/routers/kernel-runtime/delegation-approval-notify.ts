import { recordDelegationFyi } from "@tedix/db/queries/work-items/delegation-autonomy";
import { type BaseContext } from "../../orpc";
import {
	parseApprovedHomeDelegationResumeScope,
	recordApprovedHomeDelegationResumeStopOutcome,
} from "@tedix/db/queries/kernel-home-delegation-resume-dispatch";
import { withTimeout } from "@tedix/worker-kit/with-timeout";
import { errorMessage, nonNullRecord, nowIso } from "../kernel/runtime-shared";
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
	}).catch((error) => ({
		outcome: "unknown" as const,
		error: errorMessage(error),
	}));
	const receipt = stop
		.then(async ({ outcome, error }) => {
			await recordApprovedHomeDelegationResumeStopOutcome(context.db, {
				...proof,
				outcome: outcome === "skipped" ? "unknown" : outcome,
				error,
				now: nowIso(),
			});
		})
		.catch((error) =>
			console.warn(
				"[kernelRuntime] child stop receipt unavailable",
				errorMessage(error),
			),
		);
	context.waitUntil?.(receipt);
	try {
		await withTimeout(stop, 3000, "Canceled Home child stop");
	} catch (error) {
		await recordApprovedHomeDelegationResumeStopOutcome(context.db, {
			...proof,
			outcome: "unknown",
			error: errorMessage(error),
			now: nowIso(),
		});
		return;
	}
	if (!context.waitUntil) await receipt;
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
