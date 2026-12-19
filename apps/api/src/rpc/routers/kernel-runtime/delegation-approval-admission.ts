import { ORPCError } from "@orpc/server";
import { markHomeDelegationResolutionAdmissionFailed } from "@tedix/db/queries/kernel-delegation-resolution-claims";
import { type BaseContext, ErrorCodes } from "../../orpc";
import {
	createDelegationWorkItem,
	findForeignActiveAttempt,
} from "../kernel/delegation-work-item";
import { errorMessage, nonNullRecord, nowIso } from "../kernel/runtime-shared";
import type { DelegationApprovalDecision } from "./delegation-approval-decide";
import type { DelegationApprovalInput } from "./delegation-approval-load";

export type DelegationApprover = (
	context: BaseContext,
	input: DelegationApprovalInput,
) => Promise<{ type: "user" | "tedi"; id: string } | undefined>;

export type DelegationApprovalAdmission = ReturnType<
	typeof prepareDelegationApprovalAdmission
>;

export function prepareDelegationApprovalAdmission(
	context: BaseContext,
	input: DelegationApprovalInput,
	{ delegationResolutionClaimId, pending }: DelegationApprovalDecision,
	delegationApprover: DelegationApprover,
) {
	const releaseFailedAdmission = async () => {
		if (!delegationResolutionClaimId) return;
		try {
			await markHomeDelegationResolutionAdmissionFailed(context.db, {
				organizationId: input.organizationId,
				runId: input.run.id,
				expectedClaimId: delegationResolutionClaimId,
				now: nowIso(),
			});
		} catch (error) {
			// A failed release leaves the owner locked; preserve the original admission error.
			console.warn(
				"[kernelRuntime] admission failure ownership receipt unavailable",
				errorMessage(error),
			);
		}
	};
	const admitApprovedDelegationWork = async (
		work: Parameters<typeof createDelegationWorkItem>[1],
	) => {
		try {
			const riskApprovedBy = await delegationApprover(context, input);
			return {
				workItemId: await createDelegationWorkItem(context, {
					...work,
					...(riskApprovedBy ? { riskApprovedBy } : {}),
				}),
				holder: null,
			};
		} catch (error) {
			if (
				!(error instanceof ORPCError) ||
				error.code !== ErrorCodes.CONFLICT ||
				nonNullRecord(error.data)?.rejectionCode !== "already_running" ||
				!work.workItemId
			) {
				await releaseFailedAdmission();
				throw error;
			}
			// Admission is authoritative: another executor may claim after the preflight read.
			const holder = await findForeignActiveAttempt(context, {
				assigneeTediId: pending.targetTediId,
				homeRunId: input.run.id,
				organizationId: input.organizationId,
				workItemId: work.workItemId,
				now: nowIso(),
			});
			if (!holder) {
				await releaseFailedAdmission();
				throw error;
			}
			return { workItemId: work.workItemId, holder };
		}
	};
	return { admitApprovedDelegationWork, releaseFailedAdmission };
}
