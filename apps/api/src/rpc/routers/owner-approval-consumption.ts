import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { OwnerToolRequestingAgentSchema } from "@tedix/api-contract/schemas/mcp-governance";
import { TenantToolPolicyBoundDescriptorSchema } from "@tedix/api-contract/schemas/tenant-tool-policy";
import { ownerToolCallDelegationRule } from "@tedix/api-contract/utils/delegated-approvals";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { consumeOwnerToolApproval } from "@tedix/db/queries/owner-tool-approvals/consumption";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { runtimeApprovalDelegate } from "../../services/delegated-runtime-approval";
import { mayDecideWorkspaceConnection } from "../../services/os-app-connection-guards";
import { createError, ErrorCodes } from "../orpc";
import type {
	OwnerApprovalCall,
	OwnerApprovalRecord,
	OwnerApprovalResponse,
} from "./owner-approval-types";
import { approvedReplayTedi } from "./owner-approval-tedi";
import { consumedApprovalEvidence } from "./owner-tool-call-identity";
import { resolveTenantToolPolicyForGateway } from "./tenant-policy-resolution";

/**
 * A policy-bound approval can be consumed only while the exact
 * owner-reviewed rule still matches. The gateway must independently
 * verify the current mount and credential before dispatch.
 */
export async function assertPolicyBindingStillMatches(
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
			descriptor.data.kind !== "profile" ||
			descriptor.data.actorUserId !== input.userId ||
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
export async function consumeApprovedOwnerCall(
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
	let replayAgent: OwnerApprovalResponse["replayAgent"];
	if (
		stored.requestingAgent &&
		input.target.transport === "rpc" &&
		approval.status === "approved" &&
		approval.expiresAt > now &&
		typeof stored.consumedAt !== "string" &&
		input.replayUserId === stored.initiatedByUserId
	) {
		const agent = OwnerToolRequestingAgentSchema.safeParse(
			stored.requestingAgent,
		);
		const active = agent.success
			? await resolveAuthorizedExternalAgentMcpSession(context.db, {
					organizationId: input.organizationId,
					...agent.data,
					now,
				})
			: null;
		if (agent.success && active) {
			const clientId = agent.data.clientRecordId.startsWith("session:")
				? `external-agent:${agent.data.principalId}`
				: active.credential.clientId;
			if (clientId)
				replayAgent = {
					...agent.data,
					clientId,
					mcpServerId: active.credential.mcpServerId,
				};
		}
	}
	const replayTedi = approvedReplayTedi(input, approval, stored, now);
	const approved =
		approval.status === "approved" &&
		(!stored.requestingTedi || Boolean(replayTedi)) &&
		(!stored.requestingAgent ||
			(typeof stored.requestingAttemptId === "string" &&
				approverId === stored.approverUserId &&
				(input.target.transport === "rpc"
					? Boolean(replayAgent)
					: input.replayUserId === approverId))) &&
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
					...(replayAgent ? { replayAgent } : {}),
					...(replayTedi ? { replayTedi } : {}),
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
