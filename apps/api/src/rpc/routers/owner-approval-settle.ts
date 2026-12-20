import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { getScopedWorkItem } from "@tedix/db/queries/work-items/factory-state";
import { canonicalDigest, canonicalJson } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import {
	assertPolicyBindingStillMatches,
	consumeApprovedOwnerCall,
} from "./owner-approval-consumption";
import { decidePendingEnrollmentOnRetry } from "./owner-approval-enrollment";
import type {
	OwnerApprovalCall,
	OwnerApprovalRecord,
	OwnerApprovalResponse,
} from "./owner-approval-types";
import {
	ownerToolCallDifferences,
	ownerToolCallIdentity,
	workApprovalScopeDigest,
} from "./owner-tool-call-identity";

/** Existing request reuse: a call that names the approval it retries. */
export async function settleRequestedApproval(
	call: OwnerApprovalCall,
	approvalRequestId: string,
): Promise<OwnerApprovalResponse> {
	const { input, enrollment, now, approvalUrl } = call;
	const loaded = await loadRequestedApproval(call, approvalRequestId);
	if ("missing" in loaded) return loaded.missing;
	const { approval, stored, storedTarget, storedFingerprint } = loaded;
	if (
		approval.expiresAt <= now &&
		(approval.status === "pending" ||
			(enrollment &&
				approval.status === "approved" &&
				typeof stored.consumedAt !== "string"))
	)
		return {
			approved: false,
			approvalRequestId: approval.id,
			status: "expired",
			url: approvalUrl(approval.id),
		};
	const approvalWork = await resolveStoredApprovalWork(call, stored);
	if (input.requestingAgent) return agentPollResponse(call, approval, stored);
	await assertPolicyBindingStillMatches(call, storedTarget);
	const decided = await decidePendingEnrollmentOnRetry(
		call,
		approval,
		approvalWork,
	);
	if (decided) return decided;
	return consumeApprovedOwnerCall(
		call,
		approval,
		stored,
		storedFingerprint,
		approvalWork,
	);
}

/** Existing request reuse: the stored row must be this exact call. */
async function loadRequestedApproval(
	call: OwnerApprovalCall,
	approvalRequestId: string,
): Promise<
	| { missing: OwnerApprovalResponse }
	| {
			approval: OwnerApprovalRecord;
			stored: Record<string, unknown>;
			storedTarget: Record<string, unknown>;
			storedFingerprint: string;
	  }
> {
	const {
		context,
		input,
		enrollment,
		requestingUserId,
		fingerprint,
		approvalUrl,
		caller,
	} = call;
	const { workspaceConnection } = caller;
	const approval = await getApprovalRequestById(context.db, approvalRequestId);
	if (
		!approval ||
		approval.orgId !== input.organizationId ||
		approval.actionType !== "mcp.tool_call" ||
		typeof approval.payload.fingerprint !== "string"
	) {
		if (enrollment)
			return {
				missing: {
					approved: false,
					approvalRequestId,
					status: "missing",
					url: approvalUrl(approvalRequestId),
				},
			};
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Approval request not found in this organization",
		);
	}
	const storedFingerprint = approval.payload.fingerprint;
	const stored = approval.payload as Record<string, unknown>;
	const storedTarget =
		stored.target && typeof stored.target === "object"
			? (stored.target as Record<string, unknown>)
			: {};
	const useDispatchHash = typeof storedTarget.dispatchHash === "string";
	const callIdentity = ownerToolCallIdentity(
		{ ...input, userId: requestingUserId },
		useDispatchHash,
	);
	const storedIdentity = ownerToolCallIdentity(
		{
			organizationId: approval.orgId,
			userId:
				typeof stored.initiatedByUserId === "string"
					? stored.initiatedByUserId
					: "",
			toolId: typeof stored.toolId === "string" ? stored.toolId : "",
			target: storedTarget,
			args:
				stored.args && typeof stored.args === "object"
					? (stored.args as Record<string, unknown>)
					: {},
		},
		useDispatchHash,
	);
	if (
		(input.requestingAgent &&
			(stored.toolId !== input.toolId ||
				stored.appSlug !== input.appSlug ||
				(await canonicalDigest(stored.target)) !==
					(await canonicalDigest(input.target)))) ||
		(storedFingerprint !== fingerprint &&
			(workspaceConnection ||
				(!useDispatchHash && typeof storedTarget.configHash !== "string") ||
				canonicalJson(storedIdentity) !== canonicalJson(callIdentity)))
	) {
		const differences = ownerToolCallDifferences(storedIdentity, callIdentity);
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Approval ${approval.id} is for a different call (${differences.join(", ") || "bindings"} differ); request a new approval`,
		);
	}
	return { approval, stored, storedTarget, storedFingerprint };
}

/** Existing request reuse: an agent's call stays valid while its Work scope holds. */
async function resolveStoredApprovalWork(
	call: OwnerApprovalCall,
	stored: Record<string, unknown>,
): Promise<{ id: string; version: number } | undefined> {
	const { context, input } = call;
	let approvalWork: { id: string; version: number } | undefined;
	if (stored.requestingAgent) {
		const work =
			typeof stored.workItemId === "string"
				? await getScopedWorkItem(
						context.db,
						input.organizationId,
						stored.workItemId,
					)
				: undefined;
		// A Work update that leaves its scope unchanged (a restart, a
		// priority change) keeps the approval; rows parked before the
		// scope digest existed still need the exact version.
		if (
			!work ||
			work.disposition !== "accepted" ||
			(work.version !== stored.requestingWorkVersion &&
				(typeof stored.requestingWorkScopeDigest !== "string" ||
					stored.requestingWorkScopeDigest !==
						(await workApprovalScopeDigest(work))))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Work changed since this call was requested (its title, outcome, owner, reviewer, risk or project); request a new approval",
			);
		approvalWork = { id: work.id, version: work.version };
	}
	return approvalWork;
}

/** Existing request reuse: an agent polling its own card never gets execution authority. */
function agentPollResponse(
	call: OwnerApprovalCall,
	approval: OwnerApprovalRecord,
	stored: Record<string, unknown>,
): OwnerApprovalResponse {
	const { input, agent, now, approvalUrl } = call;
	const requester = stored.requestingAgent as
		| Record<string, unknown>
		| undefined;
	if (
		requester?.principalId !== input.requestingAgent?.principalId ||
		stored.workItemId !== agent.workItemId ||
		typeof stored.requestingAttemptId !== "string"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Approval belongs to a different Work or requesting agent",
		);
	const execution = stored.execution as Record<string, unknown> | undefined;
	// Polling never grants execution authority, including on a successor Attempt.
	return {
		approved: false,
		approvalRequestId: approval.id,
		status:
			approval.expiresAt <= now
				? "expired"
				: typeof execution?.status === "string"
					? execution.status
					: approval.status,
		url: approvalUrl(approval.id),
	};
}
