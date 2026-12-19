import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import {
	findPendingAgentToolApproval,
	findPendingOwnerToolApproval,
} from "@tedix/db/queries/owner-tool-approvals/lookup";
import {
	cancelPendingApprovalRequest,
	rebindPendingAgentToolApproval,
} from "@tedix/db/queries/owner-tool-approvals/pending";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { canonicalJson } from "../../lib/blueprint-digest";
import { policyDecidePendingEnrollment } from "./owner-approval-enrollment";
import type { OwnerApprovalCall, StageResult } from "./owner-approval-types";

const LIVE_ATTEMPT_STATES = new Set([
	"queued",
	"running",
	"waiting",
	"retrying",
]);

/** Existing request reuse: a retry of the same refused call reuses its open request. */
export async function reusePendingApproval(
	call: OwnerApprovalCall,
): Promise<StageResult> {
	const { context, input, caller, enrollment, fingerprint, now, approvalUrl } =
		call;
	const { egress, requester, organization, origin } = caller;
	const pending = await findPendingOwnerToolApproval(context.db, {
		organizationId: input.organizationId,
		fingerprint,
		now,
	});
	if (!pending) return undefined;
	// A parked enrollment that the Auto rule now covers is decided by
	// policy on this retry rather than left waiting for a human.
	if (
		input.directUserCall &&
		enrollment &&
		!input.requestingAgent &&
		!egress &&
		requester?.role === "owner" &&
		typeof input.userId === "string"
	) {
		const pendingRow = await getApprovalRequestById(context.db, pending.id);
		const decided = pendingRow
			? await policyDecidePendingEnrollment(
					context,
					pendingRow,
					{
						organizationId: input.organizationId,
						descopeUserId: input.userId,
						canonicalUserId: requester.userId ?? null,
						organizationMetadata: organization.metadata,
					},
					now,
					origin,
				)
			: undefined;
		if (decided) return decided;
	}
	return {
		approved: false,
		approvalRequestId: pending.id,
		status: "pending",
		url: approvalUrl(pending.id),
	};
}

/**
 * Existing request reuse: one open card per agent, tool and Work. A retry
 * from a later Attempt or Work revision, or with other arguments, gets the
 * card already waiting. It moves to the current Attempt so this run parks
 * on it; approving still runs only the call the card shows.
 */
export async function reuseAgentApproval(
	call: OwnerApprovalCall,
): Promise<StageResult> {
	const { context, input, agent, requestingUserId, now, approvalUrl } = call;
	const {
		workItemId,
		requestingAttemptId,
		requestingWorkVersion,
		requestingWorkScopeDigest,
		approverUserId,
	} = agent;
	if (
		input.requestingAgent &&
		workItemId &&
		requestingAttemptId &&
		requestingWorkVersion !== undefined &&
		requestingWorkScopeDigest
	) {
		let open = await findPendingAgentToolApproval(context.db, {
			organizationId: input.organizationId,
			workItemId,
			principalId: input.requestingAgent.principalId,
			appSlug: input.appSlug,
			toolId: input.toolId,
			now,
		});
		// A call bound to an Attempt that has ended can never run, so its
		// card no longer blocks this Attempt: cancel it and ask afresh.
		const earlierArgs = (open?.payload as Record<string, unknown>)?.args as
			| Record<string, unknown>
			| undefined;
		const earlierAttemptId = earlierArgs?.attemptId;
		if (
			open &&
			typeof earlierAttemptId === "string" &&
			earlierAttemptId !== input.args.attemptId
		) {
			const earlier = await getRecordedWorkItemAttempt(context.db, {
				orgId: input.organizationId,
				workItemId,
				attemptId: earlierAttemptId,
			});
			if (
				!earlier ||
				!LIVE_ATTEMPT_STATES.has(earlier.runtimeState) ||
				(earlier.expiresAt !== null && earlier.expiresAt <= now)
			) {
				await cancelPendingApprovalRequest(context.db, {
					id: open.id,
					organizationId: input.organizationId,
					resolution: `Superseded: Attempt ${earlierAttemptId} ended, so this call can no longer run.`,
				});
				open = undefined;
			}
		}
		const stored = open?.payload as Record<string, unknown> | undefined;
		if (
			open &&
			stored &&
			typeof stored.fingerprint === "string" &&
			stored.initiatedByUserId === requestingUserId &&
			stored.approverUserId === approverUserId &&
			(stored.requestingWorkVersion === requestingWorkVersion ||
				stored.requestingWorkScopeDigest === requestingWorkScopeDigest) &&
			(await rebindPendingAgentToolApproval(context.db, {
				id: open.id,
				organizationId: input.organizationId,
				fromFingerprint: stored.fingerprint,
				fingerprint: await call.fingerprintFor({
					target: stored.target,
					args: stored.args,
				}),
				requestingAttemptId,
				requestingWorkVersion,
				requestingWorkScopeDigest,
			}))
		) {
			const sameCall =
				canonicalJson(stored.target) === canonicalJson(input.target) &&
				canonicalJson(stored.args) === canonicalJson(input.args);
			return {
				approved: false,
				approvalRequestId: open.id,
				status: "pending",
				url: approvalUrl(open.id),
				...(sameCall ? {} : { forEarlierCall: true }),
			};
		}
	}
	return undefined;
}
