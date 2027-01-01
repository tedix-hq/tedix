import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { SensitiveDataEgressApprovalSchema } from "@tedix/api-contract/schemas/sensitive-data-latch";
import { PLATFORM_APPROVAL_TRANSPORT } from "@tedix/api-contract/schemas/work-platform-approval";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { findAgentApprovalWork } from "@tedix/db/queries/work-items/attempt-reads";
import { getScopedWorkItem } from "@tedix/db/queries/work-items/factory-state";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getRunSensitiveDataLatch } from "@tedix/db/queries/sensitive-data-latch";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { createError, ErrorCodes } from "../orpc";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import { isExternalAgentEnrollment } from "@tedix/api-contract/utils/owner-tool-execution";
import type { BaseContext } from "../orpc";
import { assertGatewayOrganization } from "./mcp-governance-context";
import { allowPrivateDraftPreview } from "./owner-approval-draft-preview";
import { autoApproveOwnerEnrollment } from "./owner-approval-enrollment";
import { createOwnerApprovalRequest } from "./owner-approval-create";
import {
	reuseAgentApproval,
	reusePendingApproval,
} from "./owner-approval-reuse";
import { settleRequestedApproval } from "./owner-approval-settle";
import { resolveRequestingTedi } from "./owner-approval-tedi";
import {
	ownerApprovalUrl,
	type OwnerApprovalCall,
	type OwnerApprovalCaller,
	type OwnerApprovalInput,
	type OwnerApprovalResponse,
	type RequestingAgentWork,
	type RequestingTedi,
	type StageResult,
} from "./owner-approval-types";
import { workApprovalScopeDigest } from "./owner-tool-call-identity";
import { WORK_GMAIL_DRAFT_TRANSPORT } from "@tedix/api-contract/schemas/work-gmail-draft";

export async function handleOwnerToolApprovalRequest(
	context: BaseContext,
	input: OwnerApprovalInput,
): Promise<OwnerApprovalResponse> {
	if (input.target.transport === WORK_GMAIL_DRAFT_TRANSPORT)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Gmail test drafts use the Work approval route",
		);
	if (input.target.transport === PLATFORM_APPROVAL_TRANSPORT)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Platform calls use the Work approval route",
		);
	await assertGatewayOrganization(context, input.organizationId);
	const agent = await resolveRequestingAgentWork(context, input);
	const tedi = await resolveRequestingTedi(context, input);
	const caller = await checkOwnerApprovalCaller(context, input);
	const readAllowed = await checkWorkspaceConnectionRead(
		context,
		input,
		caller,
	);
	if (readAllowed) return readAllowed;
	const previewAllowed = await allowPrivateDraftPreview(
		context,
		input,
		tedi,
		caller,
	);
	if (previewAllowed) return previewAllowed;
	const enrollment = isExternalAgentEnrollment(input.target);
	const selfAuthorized = authorizeDirectUserCall(input, caller, enrollment);
	if (selfAuthorized) return selfAuthorized;
	const call = await buildOwnerApprovalCall(
		context,
		input,
		agent,
		tedi,
		caller,
		enrollment,
	);
	if (input.approvalRequestId)
		return settleRequestedApproval(call, input.approvalRequestId);
	return (
		(await reusePendingApproval(call)) ??
		(await reuseAgentApproval(call)) ??
		(await autoApproveOwnerEnrollment(call)) ??
		(await createOwnerApprovalRequest(call))
	);
}

/** Input and caller checks: the agent's one live Work Attempt, when it asks. */
async function resolveRequestingAgentWork(
	context: BaseContext,
	input: OwnerApprovalInput,
): Promise<RequestingAgentWork> {
	let workItemId = input.workItemId;
	let requestingAttemptId: string | undefined;
	let requestingWorkVersion: number | undefined;
	let requestingWorkScopeDigest: string | undefined;
	let approverUserId: string | undefined;
	if (input.requestingAgent) {
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId: input.organizationId,
			...input.requestingAgent,
			now: new Date().toISOString(),
		});
		if (
			!active ||
			(input.target.transport !== "rpc" && input.target.transport !== "mcp") ||
			input.target.sensitiveDataEgress !== undefined
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a verified agent may request this exact native call approval",
			);
		const admittedWork = await findAgentApprovalWork(context.db, {
			orgId: input.organizationId,
			principalId: input.requestingAgent.principalId,
			externalSessionKey: active.session.externalSessionKey,
			now: new Date().toISOString(),
		});
		if (!admittedWork || (workItemId && workItemId !== admittedWork.workItemId))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An exact native approval request requires this agent's one live Work Attempt",
			);
		if (
			admittedWork.accountableOwnerType !== "user" ||
			!admittedWork.accountableOwnerId ||
			(input.userId !== undefined &&
				input.userId !== admittedWork.accountableOwnerId) ||
			(active.principal.credentialBindingType === "owner_user" &&
				active.principal.credentialBindingId !==
					admittedWork.accountableOwnerId) ||
			(admittedWork.reviewerId && admittedWork.reviewerType !== "user")
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Exact native approval requires user-accountable Work owned by the requesting owner",
			);
		workItemId = admittedWork.workItemId;
		requestingAttemptId = admittedWork.attemptId;
		const work = await getScopedWorkItem(
			context.db,
			input.organizationId,
			workItemId,
		);
		if (work.disposition !== "accepted")
			throw createError(ErrorCodes.FORBIDDEN, "Work is no longer accepted");
		requestingWorkVersion = work.version;
		requestingWorkScopeDigest = await workApprovalScopeDigest(work);
		input.userId = admittedWork.accountableOwnerId;
		approverUserId = admittedWork.reviewerId ?? admittedWork.accountableOwnerId;
		if (approverUserId === input.requestingAgent.principalId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An agent cannot approve its own call",
			);
	}
	return {
		workItemId,
		requestingAttemptId,
		requestingWorkVersion,
		requestingWorkScopeDigest,
		approverUserId,
	};
}

/** Input and caller checks: the requester, the sensitive-data lock and the origin. */
async function checkOwnerApprovalCaller(
	context: BaseContext,
	input: OwnerApprovalInput,
): Promise<OwnerApprovalCaller> {
	if (!input.userId && !context.workspaceConnectionRead)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A verified requesting owner is required",
		);
	const egress =
		input.target.sensitiveDataEgress === undefined
			? null
			: SensitiveDataEgressApprovalSchema.parse(
					input.target.sensitiveDataEgress,
				);
	const organization = await getOrganizationById(
		context.db,
		input.organizationId,
	);
	if (egress) {
		const state = await getRunSensitiveDataLatch(context.db, {
			organizationId: input.organizationId,
			runRef: egress.runRef,
		});
		if (
			organization?.metadata?.sensitiveDataEgressApproval !== true ||
			!state.active ||
			state.latch?.latchedAt !== egress.latchedAt ||
			input.target.transport !== "external"
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Exact fetch approval is disabled, the turn ended, or the sensitive-data lock changed",
			);
	}
	const requester = input.userId
		? await getMemberByUserId(context.db, input.organizationId, input.userId)
		: undefined;
	// A workspace agent or app call through a linked account. The gateway
	// never sends these bindings, and they are part of the fingerprint.
	const workspaceConnection =
		typeof input.target.workspaceId === "string" &&
		typeof input.target.resourceHash === "string" &&
		typeof input.target.accountHash === "string";
	if (
		context.workspaceConnectionRead
			? context.workspaceConnectionRead.actor.kind === "user" &&
				(requester?.status !== "active" ||
					context.workspaceConnectionRead.actor.id !== input.userId)
			: requester?.status !== "active" ||
				(!workspaceConnection && !["owner", "admin"].includes(requester.role))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			workspaceConnection
				? "Tool approval requests require an active organization member"
				: input.requestingTedi
					? "This action needs an owner's or admin's approval, and only an owner or admin can ask a tedi for it. Ask one of them to request it"
					: "Tool approval requests require an active organization owner or admin",
		);
	const origin =
		organization &&
		buildSurfaceUrl("os", organization.slug, {
			platformDomain: platformDomain(context.env),
		});
	if (!organization || !origin)
		throw createError(ErrorCodes.NOT_FOUND, "Organization OS is unavailable");
	return { egress, requester, workspaceConnection, organization, origin };
}

/** Input and caller checks: a checked workspace read that needs no approval. */
async function checkWorkspaceConnectionRead(
	context: BaseContext,
	input: OwnerApprovalInput,
	caller: OwnerApprovalCaller,
): Promise<StageResult> {
	const { egress, origin } = caller;
	const workspaceRead = context.workspaceConnectionRead;
	if (workspaceRead) {
		// Only the internal checked workspace adapter attests these reads. Re-read
		// the tool so this attestation cannot turn a mutating tool into a free read.
		const tool = await getToolByIdForOrganization(context.db, {
			organizationId: input.organizationId,
			toolId: workspaceRead.toolRowId,
		});
		const annotations = tool ? resolveToolAnnotations(tool) : undefined;
		const config = tool?.config as ToolConfig | null | undefined;
		if (
			!tool?.enabled ||
			tool.toolId !== input.toolId ||
			config?.connectionReadOnly !== true ||
			config.auth?.type !== "connection" ||
			annotations?.readOnlyHint !== true ||
			annotations.destructiveHint === true ||
			!["mcp", "external"].includes(config.transport ?? "") ||
			input.requestingAgent ||
			input.directUserCall ||
			egress ||
			(workspaceRead.actor.kind !== "user" && input.userId !== undefined) ||
			typeof input.target.workspaceId !== "string" ||
			typeof input.target.conversationId !== "string" ||
			typeof input.target.resourceHash !== "string" ||
			typeof input.target.accountHash !== "string" ||
			(await canonicalDigest(input.target.actor)) !==
				(await canonicalDigest(workspaceRead.actor))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a checked workspace connection read may use this approval path",
			);
		const policy =
			config.approvalPolicies?.[`${input.appSlug}:${tool.toolId}`] ??
			config.approvalPolicy;
		// The gateway still checks the pinned live configuration and all its rules.
		if (!input.approvalRequestId && (!policy || policy === "never"))
			return { approved: true, status: "read_allowed", url: origin };
	}
	return undefined;
}

/** Input and caller checks: a human's own call needs no approval card. */
function authorizeDirectUserCall(
	input: OwnerApprovalInput,
	caller: OwnerApprovalCaller,
	enrollment: boolean,
): StageResult {
	const { egress, requester, origin } = caller;
	if (
		input.directUserCall &&
		!enrollment &&
		!input.requestingAgent &&
		!input.approvalRequestId &&
		!egress
	) {
		if (input.target.requiredRole === "owner" && requester?.role !== "owner")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an owner can run this tool",
			);
		return {
			approved: true,
			status: "self_authorized",
			url: origin,
			approvedUserId: input.userId,
		};
	}
	return undefined;
}

async function buildOwnerApprovalCall(
	context: BaseContext,
	input: OwnerApprovalInput,
	agent: RequestingAgentWork,
	tedi: RequestingTedi | undefined,
	caller: OwnerApprovalCaller,
	enrollment: boolean,
): Promise<OwnerApprovalCall> {
	const {
		workItemId,
		requestingAttemptId,
		requestingWorkVersion,
		approverUserId,
	} = agent;
	const requestingUserId = input.userId ?? "";
	const fingerprintFor = (call: { target: unknown; args: unknown }) =>
		canonicalDigest({
			organizationId: input.organizationId,
			userId: requestingUserId,
			appSlug: input.appSlug,
			toolId: input.toolId,
			target: call.target,
			args: call.args,
			...(input.requestingAgent
				? {
						workItemId,
						requestingAttemptId,
						requestingWorkVersion,
						approverUserId,
						principalId: input.requestingAgent.principalId,
					}
				: {}),
			...(tedi ? { requestingTediId: tedi.tediId } : {}),
		});
	return {
		context,
		input,
		agent,
		tedi,
		caller,
		enrollment,
		requestingUserId,
		fingerprint: await fingerprintFor(input),
		now: new Date().toISOString(),
		fingerprintFor,
		approvalUrl: (id) => ownerApprovalUrl(caller.origin, id, enrollment),
	};
}
