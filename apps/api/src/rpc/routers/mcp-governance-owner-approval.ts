import { runtimeApprovalDelegate } from "../../services/delegated-runtime-approval";
import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals/create";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import {
	consumeHomeToolApprovalCall,
	consumeOwnerToolApproval,
} from "@tedix/db/queries/owner-tool-approvals/consumption";
import {
	findPendingOwnerToolApproval,
	getApprovalAnchor,
} from "@tedix/db/queries/owner-tool-approvals/lookup";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import {
	approvingUserId,
	parseHomeToolWritePayload,
} from "./kernel/write-executor-owner-tool";
import { initiatingAgentMayStillAct } from "./kernel/write-initiator-access";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { createError, ErrorCodes } from "../orpc";
import {
	type RequestMachineToolApprovalInput,
	TenantToolPolicyProfileDescriptorSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import { createProviderProbeReceipt } from "@tedix/db/queries/provider-probe-receipts";
import { isActiveOwnerOrAdmin } from "../org-membership";
import type { BaseContext } from "../orpc";
import {
	readGatewayAgentIdentityHeaders,
	readGatewayIdentityHeaders,
} from "../gateway-identity-headers";
import { assertGatewayOrganization, serviceOs } from "./mcp-governance-context";
import { resolveTenantToolPolicyForGateway } from "./tenant-policy-resolution";
import { skillForStart } from "./owner-approval-create";
import { handleOwnerToolApprovalRequest } from "./owner-approval-request";
import {
	consumedApprovalEvidence,
	ownerToolApprovalTitle,
} from "./owner-tool-call-identity";

const RUNNABLE_SKILL_STATES = new Set(["active", "proven", "crystallized"]);

async function requestMachineApproval(
	context: BaseContext,
	input: RequestMachineToolApprovalInput,
) {
	// withServiceAuth does not copy these headers; withAuth does.
	readGatewayAgentIdentityHeaders(context);
	await assertGatewayOrganization(context, input.organizationId);
	const principalId = context.externalAgentPrincipalId;
	const sessionId = context.externalAgentSessionId;
	const clientRecordId = context.externalAgentClientRecordId;
	if (
		!principalId ||
		!sessionId ||
		!clientRecordId ||
		(input.descriptor.kind === "machine" &&
			!context.tediScopes?.includes("connections.execute"))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A verified machine session with the required grant is required",
		);
	const decision = await resolveTenantToolPolicyForGateway(context, {
		organizationId: input.organizationId,
		descriptor: input.descriptor,
		descriptorDigest: input.descriptorDigest,
		args: input.args,
	});
	if (
		!decision.matched ||
		decision.revisionId !== input.revisionId ||
		decision.ruleDigest !== input.ruleDigest ||
		(!decision.defaultAsk && decision.effect?.disposition !== "ask")
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Machine policy changed or does not require approval",
		);
	const organization = await getOrganizationById(
		context.db,
		input.organizationId,
	);
	const origin =
		organization &&
		buildSurfaceUrl("os", organization.slug, {
			platformDomain: platformDomain(context.env),
		});
	if (!origin)
		throw createError(ErrorCodes.NOT_FOUND, "Organization OS is unavailable");
	const fingerprint = await canonicalDigest({
		organizationId: input.organizationId,
		principalId,
		sessionId,
		clientRecordId,
		descriptorDigest: input.descriptorDigest,
		revisionId: input.revisionId,
		ruleDigest: input.ruleDigest,
		args: input.args,
	});
	const now = new Date().toISOString();
	const url = (id: string) =>
		`${origin.replace(/\/+$/, "")}/work?tab=needs-you&type=approvals&approval=${id}`;
	if (input.approvalRequestId) {
		const approval = await getApprovalRequestById(
			context.db,
			input.approvalRequestId,
		);
		if (
			!approval ||
			approval.orgId !== input.organizationId ||
			approval.actionType !== "mcp.tool_call" ||
			approval.payload.kind !== "mcp_machine_tool_call" ||
			approval.payload.fingerprint !== fingerprint
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Approval is for a different machine call",
			);
		const approverId = approvingUserId(approval.resolvedBy);
		const approver = approverId
			? await getMemberByUserId(context.db, input.organizationId, approverId)
			: undefined;
		const approved =
			approval.status === "approved" &&
			approver?.status === "active" &&
			["owner", "admin"].includes(approver.role) &&
			(await consumeOwnerToolApproval(context.db, {
				id: approval.id,
				organizationId: input.organizationId,
				fingerprint,
				now,
			}));
		return {
			approved: Boolean(approved),
			approvalRequestId: approval.id,
			status: approved
				? "consumed"
				: approval.status === "pending" && approval.expiresAt <= now
					? "expired"
					: approval.status,
			url: url(approval.id),
			...(approved
				? {
						evidence: await consumedApprovalEvidence(
							approval,
							{
								presentation: "machine_request.v1",
								toolId: input.descriptor.mount.sourceToolId,
								principalId,
								argsDigest: await canonicalDigest(approval.payload.args ?? {}),
							},
							now,
						),
					}
				: {}),
		};
	}
	const pending = await findPendingOwnerToolApproval(context.db, {
		organizationId: input.organizationId,
		fingerprint,
		now,
	});
	if (pending)
		return {
			approved: false,
			approvalRequestId: pending.id,
			status: "pending",
			url: url(pending.id),
		};
	const anchor = await getApprovalAnchor(context.db, input.organizationId);
	if (!anchor)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Organization has no approval anchor",
		);
	const id = crypto.randomUUID();
	await createApprovalRequestWithAudit(
		context.db,
		{
			id,
			orgId: input.organizationId,
			tediId: anchor.id,
			actionType: "mcp.tool_call",
			description: `Allow the machine to ${input.descriptor.mount.sourceToolId.replace(/[_-]+/g, " ")}? Nothing has run yet. After approval, the same machine session must retry the exact call.`,
			payload: {
				kind: "mcp_machine_tool_call",
				principalId,
				sessionId,
				clientRecordId,
				riskTier: decision.effect?.riskTier ?? "high_impact_write",
				blastRadius: decision.effect?.blastRadius ?? "external_system",
				descriptor: input.descriptor,
				descriptorDigest: input.descriptorDigest,
				revisionId: input.revisionId,
				ruleDigest: input.ruleDigest,
				args: input.args,
				fingerprint,
			},
			createdAt: now,
			expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
		},
		{
			organizationId: input.organizationId,
			actorId: principalId,
			actorType: "m2m",
			action: "approval.requested",
			resourceType: "approval_request",
			resourceId: id,
			metadata: {
				source: "mcp.gateway",
				toolId: input.descriptor.mount.sourceToolId,
			},
		},
	);
	return {
		approved: false,
		approvalRequestId: id,
		status: "pending",
		url: url(id),
	};
}

export const resolveHomeToolApproval =
	serviceOs.resolveHomeToolApproval.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		const approval = await getApprovalRequestById(
			context.db,
			input.approvalRequestId,
		);
		const payload = parseHomeToolWritePayload(approval?.payload);
		const digest = await canonicalDigest(input.args);
		// Human receipts name the requester or approver. Policy receipts for
		// agent-started runs bind to the stored agent on the tenant credential;
		// neither path borrows a human's personal connection or scopes.
		const delegateReceipt = DelegatedApprovalReceiptSchema.safeParse(
			approval?.payload.delegatedApproval,
		).data;
		const delegated =
			approval && delegateReceipt
				? await runtimeApprovalDelegate(context, approval, delegateReceipt)
				: null;
		if (delegateReceipt && !delegated) return { approved: false };
		const approvedByUserId = approvingUserId(approval?.resolvedBy);
		const policyAgent =
			!input.userId &&
			input.credential === "tenant" &&
			approval?.resolvedBy === "policy" &&
			!payload?.initiatedByUserId &&
			Boolean(payload?.initiatedByAgentPrincipalId);
		const principalMatches = payload?.initiatedByUserId
			? payload.initiatedByUserId === input.userId
			: policyAgent ||
				(input.credential === "tenant" &&
					approvedByUserId !== undefined &&
					approvedByUserId === input.userId);
		if (
			approval?.orgId !== input.organizationId ||
			approval.actionType !== "home.tool_write" ||
			approval.status !== "approved" ||
			!payload ||
			payload.organizationId !== input.organizationId ||
			!principalMatches ||
			payload.appSlug !== input.appSlug ||
			payload.toolName !== input.toolName ||
			payload.connectionBinding !== input.connectionBinding ||
			!(
				await Promise.all(
					[payload.args, ...(payload.additionalArgs ?? [])].map(
						canonicalDigest,
					),
				)
			).includes(digest)
		)
			return { approved: false };
		if (
			payload.initiatedByAgentPrincipalId &&
			!(await initiatingAgentMayStillAct(
				context,
				input.organizationId,
				payload.initiatedByAgentPrincipalId,
			))
		)
			return { approved: false };
		if (input.userId) {
			const initiator = await getMemberByUserId(
				context.db,
				input.organizationId,
				input.userId,
			);
			if (initiator?.status !== "active") return { approved: false };
		}
		// The canonical resolve path already checked os:approve, including
		// explicit member grants. Recheck membership without narrowing it to roles.
		if (approval.resolvedBy !== "policy" && !delegated) {
			const approver = approval.resolvedBy
				? await getMemberByUserId(
						context.db,
						input.organizationId,
						approval.resolvedBy.replace(/^user:/, ""),
					)
				: undefined;
			if (approver?.status !== "active") return { approved: false };
		}
		const run = await getKernelRuntimeRun(context.db, {
			id: payload.homeRunId,
			organizationId: input.organizationId,
		});
		// Settlement owns the one-shot run claim. A parked or terminal run is
		// never authority to replay the same approved call.
		if (!(
			run?.status === "running" &&
			run.conversationId === payload.conversationId &&
			run.metadata?.approvalStatus === "approved" &&
			run.metadata.kernelWriteExecutedAt
		))
			return { approved: false };
		// While the run is still running, the same call must not run twice.
		const now = new Date().toISOString();
		const approved = await consumeHomeToolApprovalCall(context.db, {
			id: input.approvalRequestId,
			organizationId: input.organizationId,
			slot: `${input.credential}_${digest}`,
			now,
		});
		return {
			approved,
			...(approved && input.connectionBinding
				? {
						connectionAuthorized: true as const,
						...(input.credential === "user" && payload.startedByPerson
							? { startedByPerson: true as const }
							: {}),
					}
				: {}),
			...(approved && payload.initiatedByAgentPrincipalId
				? { initiatingAgentPrincipalId: payload.initiatedByAgentPrincipalId }
				: {}),
			...(approved
				? {
						// The tray shows the write summary for the stored call; the
						// matched arguments are one of the stored argument sets.
						evidence: await consumedApprovalEvidence(
							approval,
							{
								presentation: "home_request.v1",
								appSlug: payload.appSlug,
								toolName: payload.toolName,
								argsDigest: digest,
							},
							now,
						),
					}
				: {}),
		};
	});

export const recordPolicyToolApproval =
	serviceOs.recordPolicyToolApproval.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		// The anchor supplies the approval queue's FK, never tedi authority.
		const anchor = await getApprovalAnchor(context.db, input.organizationId);
		if (!anchor) return { approvalRequestId: null };
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		const actor = input.userId ?? input.tediId ?? "mcp.gateway";
		await createApprovalRequestWithAudit(
			context.db,
			{
				id,
				orgId: input.organizationId,
				tediId: anchor.id,
				actionType: "mcp.tool_call",
				description: ownerToolApprovalTitle(input.toolId, undefined),
				payload: {
					kind: "mcp_tool_call",
					appSlug: input.appSlug,
					toolId: input.toolId,
					platformOperation: input.operationId,
					approvalRule: input.operationId,
					approvalReason: input.reason,
					...(input.userId ? { initiatedByUserId: input.userId } : {}),
					...(input.tediId ? { initiatedByTediId: input.tediId } : {}),
					...(input.externalAgentPrincipalId
						? { externalAgentPrincipalId: input.externalAgentPrincipalId }
						: {}),
				},
				createdAt: now,
				expiresAt: now,
				// Settled at creation by policy: Activity reads resolvedBy "policy"
				// as an automatic approval. Nothing waits on this row.
				automaticApproval: { tediId: "policy", reason: input.reason },
			},
			{
				organizationId: input.organizationId,
				actorId: actor,
				actorType: input.userId ? "user" : input.tediId ? "tedi" : "service",
				action: "approval.approved",
				resourceType: "approval_request",
				resourceId: id,
				metadata: {
					source: "mcp.gateway",
					resolvedBy: "policy",
					appSlug: input.appSlug,
					toolId: input.toolId,
					platformOperation: input.operationId,
					approvalRule: input.operationId,
					approvalReason: input.reason,
				},
			},
		);
		return { approvalRequestId: id };
	});

export const prepareOwnerPolicyReplay =
	serviceOs.prepareOwnerPolicyReplay.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		// withServiceAuth does not copy these headers; withAuth does.
		readGatewayIdentityHeaders(context);
		const actor = context.gatewayEndUserId;
		if (
			context.authType !== "service-binding" ||
			context.headers.get("X-Tedix-Kernel") !== "true" ||
			!actor ||
			!context.tediScopes?.includes("connections.execute") ||
			!(await isActiveOwnerOrAdmin(context, input.organizationId, actor))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Verified requester and connection access are required",
			);
		const approval = await getApprovalRequestById(
			context.db,
			input.approvalRequestId,
		);
		const now = new Date().toISOString();
		const stored = approval?.payload as Record<string, unknown> | undefined;
		// The gateway asks on every approved replay; most approvals carry no
		// tenant policy binding and take the ordinary owner-approval path.
		const storedTarget = stored?.target;
		if (
			approval?.orgId === input.organizationId &&
			approval.actionType === "mcp.tool_call" &&
			!(
				storedTarget &&
				typeof storedTarget === "object" &&
				"tenantPolicyBinding" in storedTarget &&
				storedTarget.tenantPolicyBinding
			)
		)
			return null;
		if (
			!approval ||
			approval.orgId !== input.organizationId ||
			approval.actionType !== "mcp.tool_call" ||
			approval.status !== "approved" ||
			approval.expiresAt <= now ||
			stored?.kind !== "mcp_tool_call" ||
			stored.initiatedByUserId !== actor ||
			typeof stored.consumedAt === "string" ||
			!stored.args ||
			(await canonicalDigest(stored.args)) !==
				(await canonicalDigest(input.args))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Approved call is unavailable or does not match",
			);
		const approver = approvingUserId(approval.resolvedBy);
		if (
			!approver ||
			!(await isActiveOwnerOrAdmin(context, input.organizationId, approver))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Approver is no longer authorized",
			);
		const target = stored.target;
		const raw =
			target && typeof target === "object" && !Array.isArray(target)
				? (target as Record<string, unknown>).tenantPolicyBinding
				: null;
		const binding =
			raw && typeof raw === "object" && !Array.isArray(raw)
				? (raw as Record<string, unknown>)
				: null;
		const descriptor = TenantToolPolicyProfileDescriptorSchema.safeParse(
			binding?.descriptor,
		);
		if (
			!descriptor.success ||
			descriptor.data.actorUserId !== actor ||
			typeof binding?.descriptorDigest !== "string" ||
			typeof binding.revisionId !== "string" ||
			typeof binding.ruleDigest !== "string"
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Approved policy binding is invalid",
			);
		const current = await resolveTenantToolPolicyForGateway(context, {
			organizationId: input.organizationId,
			descriptor: descriptor.data,
			descriptorDigest: binding.descriptorDigest,
			args: input.args,
		});
		if (
			!current.matched ||
			current.revisionId !== binding.revisionId ||
			current.ruleDigest !== binding.ruleDigest ||
			(!current.defaultAsk && current.effect?.disposition !== "ask")
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Tool policy changed or was revoked",
			);
		const probeReceiptId = crypto.randomUUID();
		await createProviderProbeReceipt(context.db, {
			id: probeReceiptId,
			organizationId: input.organizationId,
			actorUserId: actor,
			profileId: descriptor.data.profileId,
			profileDigest: descriptor.data.profileDigest,
			argsDigest: await canonicalDigest(input.args),
			expiresAt: new Date(Date.now() + 30_000).toISOString(),
		});
		return {
			binding: {
				descriptor: descriptor.data,
				descriptorDigest: binding.descriptorDigest,
				revisionId: binding.revisionId,
				ruleDigest: binding.ruleDigest,
			},
			probeReceiptId,
		};
	});

export const requestMachineToolApproval =
	serviceOs.requestMachineToolApproval.handler(({ input, context }) =>
		requestMachineApproval(context, input),
	);

export const requestNativeMachineToolApproval =
	serviceOs.requestNativeMachineToolApproval.handler(({ input, context }) =>
		requestMachineApproval(context, input),
	);

export const requestOwnerToolApproval =
	serviceOs.requestOwnerToolApproval.handler(({ input, context }) =>
		handleOwnerToolApprovalRequest(context, input),
	);

export const resolveOwnerSkillStart = serviceOs.resolveOwnerSkillStart.handler(
	async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		if (
			!(await isActiveOwnerOrAdmin(context, input.organizationId, input.userId))
		)
			return { approved: false };
		const skill = await skillForStart(context, input.organizationId, input);
		const files = (skill?.files ?? null) as Record<string, string> | null;
		// Drafts keep the certification path; effects inside keep their gates.
		if (
			!skill ||
			!RUNNABLE_SKILL_STATES.has(skill.lifecycleState ?? "") ||
			!files?.["scripts/workflow.ts"]
		)
			return { approved: false };
		return {
			approved: true,
			skillId: skill.id,
			...(skill.revision ? { revision: skill.revision } : {}),
		};
	},
);
