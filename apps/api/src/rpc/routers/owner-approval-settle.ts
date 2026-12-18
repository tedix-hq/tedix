import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { TenantToolPolicyBoundDescriptorSchema } from "@tedix/api-contract/schemas/tenant-tool-policy";
import { ownerToolCallDelegationRule } from "@tedix/api-contract/utils/delegated-approvals";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { consumeOwnerToolApproval } from "@tedix/db/queries/owner-tool-approval-execution";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getScopedWorkItem } from "@tedix/db/queries/work-items/factory-state";
import { canonicalDigest, canonicalJson } from "../../lib/blueprint-digest";
import { runtimeApprovalDelegate } from "../../services/delegated-runtime-approval";
import { mayDecideWorkspaceConnection } from "../../services/os-app-connection";
import { createError, ErrorCodes } from "../orpc";
import { decidePendingEnrollmentOnRetry } from "./owner-approval-enrollment";
import type {
	OwnerApprovalCall,
	OwnerApprovalRecord,
	OwnerApprovalResponse,
} from "./owner-approval-types";
import { resolveTenantToolPolicyForGateway } from "./tenant-policy-resolution";
import {
	consumedApprovalEvidence,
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

/**
 * A policy-bound approval can be consumed only while the exact
 * owner-reviewed rule still matches. The gateway must independently
 * verify the current mount and credential before dispatch.
 */
async function assertPolicyBindingStillMatches(
	call: OwnerApprovalCall,
	storedTarget: Record<string, unknown>,
): Promise<void> {
	const { context, input } = call;
	if (Object.hasOwn(storedTarget, "tenantPolicyBinding")) {
		const binding = storedTarget.tenantPolicyBinding;
		if (!binding || typeof binding !== "object" || Array.isArray(binding))
			throw createError(ErrorCodes.FORBIDDEN, "Tool policy binding is invalid");
		const fields = binding as Record<string, unknown>;
		const descriptor = TenantToolPolicyBoundDescriptorSchema.safeParse(
			fields.descriptor,
		);
		if (
			!descriptor.success ||
			("kind" in descriptor.data &&
				(descriptor.data.kind !== "profile" ||
					descriptor.data.actorUserId !== input.userId)) ||
			typeof fields.descriptorDigest !== "string" ||
			typeof fields.revisionId !== "string" ||
			typeof fields.ruleDigest !== "string"
		)
			throw createError(ErrorCodes.FORBIDDEN, "Tool policy binding is invalid");
		const current = await resolveTenantToolPolicyForGateway(context, {
			organizationId: input.organizationId,
			descriptor: descriptor.data,
			descriptorDigest: fields.descriptorDigest,
			args: input.args,
		});
		if (
			!current.matched ||
			current.revisionId !== fields.revisionId ||
			current.ruleDigest !== fields.ruleDigest
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Tool policy changed or was revoked; request a new approval",
			);
	}
}

/** Existing request reuse: consume the approved call, or report where the request stands. */
async function consumeApprovedOwnerCall(
	call: OwnerApprovalCall,
	approval: OwnerApprovalRecord,
	stored: Record<string, unknown>,
	storedFingerprint: string,
	approvalWork: { id: string; version: number } | undefined,
): Promise<OwnerApprovalResponse> {
	const { context, input, caller, enrollment, now, approvalUrl } = call;
	const { workspaceConnection } = caller;
	const delegatedReceipt = DelegatedApprovalReceiptSchema.safeParse(
		stored.delegatedApproval,
	).data;
	const delegated =
		delegatedReceipt &&
		(await liveCallStillDelegatable(call, stored)) &&
		(await runtimeApprovalDelegate(context, approval, delegatedReceipt));
	if (delegatedReceipt && !delegated)
		return {
			approved: false,
			approvalRequestId: approval.id,
			status: "approver_revoked",
			url: approvalUrl(approval.id),
		};
	// A delegate decides for the stored owner, who must still hold the role.
	const approverId = delegated
		? typeof stored.approverUserId === "string"
			? stored.approverUserId
			: undefined
		: approval.resolvedBy?.replace(/^user:/, "");
	const approver = approverId
		? await getMemberByUserId(context.db, input.organizationId, approverId)
		: undefined;
	const approved =
		approval.status === "approved" &&
		(!stored.requestingAgent ||
			(typeof stored.requestingAttemptId === "string" &&
				approverId === stored.approverUserId &&
				(input.target.transport !== "mcp" ||
					input.replayUserId === approverId))) &&
		approver?.status === "active" &&
		(workspaceConnection
			? await mayDecideWorkspaceConnection(
					context.db,
					input.target,
					input.userId,
					approverId!,
				)
			: ["owner", "admin"].includes(approver.role) &&
				(input.target.requiredRole !== "owner" || approver.role === "owner")) &&
		((await consumeOwnerToolApproval(context.db, {
			id: approval.id,
			organizationId: input.organizationId,
			fingerprint: storedFingerprint,
			now,
			work: approvalWork,
		})) ||
			// An approved enrollment resolves to its identity until it
			// expires, even after a run whose credential never reached
			// the machine. Each run rotates the same principal's binding
			// (see createM2mPrincipal), so one credential stays live.
			(enrollment &&
				!stored.requestingAgent &&
				typeof stored.consumedAt === "string" &&
				approval.expiresAt > now));
	const execution = stored.execution as { status?: unknown } | undefined;
	return {
		approved: Boolean(approved),
		...(approved
			? {
					approvedUserId: approverId!,
					evidence: await consumedApprovalEvidence(
						approval,
						{
							presentation: "owner_request.v1",
							appSlug: stored.appSlug ?? null,
							toolId: stored.toolId ?? null,
							requesterUserId: stored.initiatedByUserId ?? null,
							argsDigest: await canonicalDigest(stored.args ?? {}),
						},
						now,
					),
				}
			: {}),
		approvalRequestId: approval.id,
		status: approved
			? "consumed"
			: approval.status === "approved" &&
				  (execution?.status === "executed" || execution?.status === "failed")
				? execution.status
				: approval.status === "approved" &&
					  typeof stored.consumedAt === "string"
					? "consumed"
					: approval.status,
		url: approvalUrl(approval.id),
	};
}

/** A delegated call runs only while the live tool keeps the class it was decided on. */
async function liveCallStillDelegatable(
	call: OwnerApprovalCall,
	stored: Record<string, unknown>,
): Promise<boolean> {
	const { input } = call;
	return (
		input.declaredClass !== undefined &&
		(await canonicalDigest(input.declaredClass)) ===
			(await canonicalDigest(stored.declaredClass ?? null)) &&
		ownerToolCallDelegationRule(
			{
				...stored,
				target: input.target,
				args: input.args,
				declaredClass: input.declaredClass,
			},
			input.organizationId,
		).eligible
	);
}
