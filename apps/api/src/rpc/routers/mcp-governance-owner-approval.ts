import { runtimeApprovalDelegate } from "../../services/delegated-runtime-approval";
import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { SensitiveDataEgressApprovalSchema } from "@tedix/api-contract/schemas/sensitive-data-latch";
import {
	createApprovalRequestWithAudit,
	getApprovalRequestById,
	consumeHomeToolApprovalCall,
	consumeOwnerToolApproval,
	cancelPendingApprovalRequest,
	findPendingAgentToolApproval,
	findPendingOwnerToolApproval,
	getApprovalAnchor,
	rebindPendingAgentToolApproval,
	resolveApprovalRequest,
} from "@tedix/db/queries/approvals";
import { getMemberByUserId } from "@tedix/db/queries/organization-members";
import {
	findAgentApprovalWork,
	getRecordedWorkItemAttempt,
} from "@tedix/db/queries/work-items/attempts";
import { getScopedWorkItem } from "@tedix/db/queries/work-items/factory-state";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { getRunSensitiveDataLatch } from "@tedix/db/queries/sensitive-data-latch";
import {
	approvingUserId,
	parseHomeToolWritePayload,
} from "./kernel/write-executor";
import { initiatingAgentMayStillAct } from "./kernel/write-approval-settlement";
import { canonicalDigest, canonicalJson } from "../../lib/blueprint-digest";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { createError, ErrorCodes } from "../orpc";
import {
	type RequestMachineToolApprovalInput,
	TenantToolPolicyBoundDescriptorSchema,
	TenantToolPolicyProfileDescriptorSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import { createProviderProbeReceipt } from "@tedix/db/queries/provider-probe-receipts";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools";
import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-crud";
import { listMachineOwners, listMachines } from "@tedix/db/queries/machines";
import { listExternalAgentPrincipals } from "@tedix/db/queries/external-agent-identity/principals";
import { WORK_DELEGATION_DEFAULTS } from "@tedix/api-contract/schemas/lane-execution";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedis";
import { isExternalAgentEnrollment } from "@tedix/api-contract/utils/owner-tool-execution";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { mayDecideWorkspaceConnection } from "../../services/os-app-connection";
import type { BaseContext } from "../orpc";
import {
	readGatewayAgentIdentityHeaders,
	readGatewayIdentityHeaders,
} from "../orpc-forwarded-identity";
import { assertGatewayOrganization, serviceOs } from "./mcp-governance-context";
import { resolveTenantToolPolicyForGateway } from "./mcp-governance-tenant-policy";

const RUNNABLE_SKILL_STATES = new Set(["active", "proven", "crystallized"]);
const LIVE_ATTEMPT_STATES = new Set([
	"queued",
	"running",
	"waiting",
	"retrying",
]);

/** The skill a gateway skill start names, read only inside the gateway organization. */
async function skillForStart(
	context: BaseContext,
	organizationId: string,
	args: Record<string, unknown>,
) {
	if (typeof args.skillId === "string" && args.skillId)
		return getSkillEntry(context.db, args.skillId, organizationId);
	if (typeof args.slug === "string" && args.slug)
		return getSkillEntryBySlug(context.db, organizationId, args.slug);
	return undefined;
}

function isSkillStart(target: Record<string, unknown>): boolean {
	return target.transport === "rpc" && target.endpoint === "skills/runWorkflow";
}

/**
 * The call an owner approval binds, independent of where it was mounted: the
 * organization, the requester, the tool's endpoint (or provider name), its
 * target and exact arguments. A `connect` session names `tedix_unified_tedix__x`;
 * on the organization gateway it is `tedix__x`, and a platform-side replay runs
 * there. The gateway dispatch hash covers the configuration that can affect
 * the call. An older receipt can prove continuity with its original config hash.
 */
function ownerToolCallIdentity(
	input: {
		organizationId: string;
		userId: string;
		toolId: string;
		target: Record<string, unknown>;
		args: Record<string, unknown>;
	},
	useDispatchHash: boolean,
) {
	const { configHash, dispatchHash, ...bindings } = input.target;
	return {
		organizationId: input.organizationId,
		userId: input.userId,
		toolName:
			input.target.transport === "rpc" &&
			typeof input.target.endpoint === "string"
				? input.target.endpoint
				: (input.toolId.split("__").at(-1) ?? input.toolId),
		target: {
			...bindings,
			configuration: useDispatchHash ? dispatchHash : configHash,
		},
		args: input.args,
	};
}

/**
 * What a Work is for and who answers for it. An agent's exact-call approval
 * stays valid across Work updates that leave all of this unchanged, such as a
 * restart or a priority or schedule change; any change here voids it.
 */
function workApprovalScopeDigest(work: WorkItem): Promise<string> {
	return canonicalDigest({
		title: work.title,
		description: work.description,
		workKind: work.workKind,
		riskLevel: work.riskLevel,
		acceptanceContract: work.acceptanceContract,
		requiredCapabilities: work.requiredCapabilities,
		requiredAuthorities: work.requiredAuthorities,
		accountableOwnerType: work.accountableOwnerType,
		accountableOwnerId: work.accountableOwnerId,
		reviewerType: work.reviewerType,
		reviewerId: work.reviewerId,
		projectId: work.projectId,
		objectiveId: work.objectiveId,
		parentWorkItemId: work.parentWorkItemId,
		rootGoal: work.rootGoal,
	});
}

/** Which bindings a retry changed, for a refusal people can act on. */
function ownerToolCallDifferences(
	stored: ReturnType<typeof ownerToolCallIdentity>,
	call: ReturnType<typeof ownerToolCallIdentity>,
): string[] {
	const differences: string[] = [];
	if (stored.organizationId !== call.organizationId)
		differences.push("organization");
	if (stored.userId !== call.userId) differences.push("requester");
	if (stored.toolName !== call.toolName) differences.push("tool");
	if (canonicalJson(stored.target) !== canonicalJson(call.target))
		differences.push("target");
	if (canonicalJson(stored.args) !== canonicalJson(call.args))
		differences.push("arguments");
	return differences;
}

/** Plain-language card title; the tool slug stays in the payload. */
function ownerToolApprovalTitle(
	toolId: string,
	skillTitle: string | undefined,
	args: Record<string, unknown> = {},
): string {
	if (skillTitle) return `Run skill: ${skillTitle}`;
	if (
		["retire_unstarted_skill_workflow", "retireUnstartedWorkflow"].includes(
			toolId.split("__").at(-1) ?? toolId,
		)
	)
		return "Retire the old workflow without restarting it";
	const action = (toolId.split("__").at(-1) ?? toolId)
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.trim();
	if (/^(?:execute|run)$/i.test(action))
		return typeof args.code === "string"
			? "Run the submitted code"
			: typeof args.command === "string"
				? "Run the submitted command"
				: `Run the ${action.toLowerCase()} tool`;
	if (!action.includes(" "))
		return action
			? `Run the ${action.toLowerCase()} tool`
			: "Run the submitted tool call";
	return action[0]!.toUpperCase() + action.slice(1);
}

/**
 * Evidence for an approval request this call consumed: the approver and
 * time from the stored row, and `presentedHash`, a `canonicalDigest` of what
 * the approval queue shows for it: the stored `description` (the request's
 * title, app and requester line) plus the stored call identity passed in
 * `presented`, which always carries a digest of the stored arguments. Only
 * stored fields are hashed, never the caller's copy.
 */
async function consumedApprovalEvidence(
	approval: {
		description: string;
		resolvedBy: string | null;
		resolvedAt: string | null;
	},
	presented: Record<string, unknown>,
	now: string,
) {
	return {
		approverId:
			approval.resolvedBy === "policy"
				? "policy"
				: (approvingUserId(approval.resolvedBy) ?? "unknown"),
		approvedAt: approval.resolvedAt ?? now,
		presentedHash: await canonicalDigest({
			description: approval.description,
			...presented,
		}),
	};
}

/**
 * The Auto rule for runner enrollment: the owner's own CLI may enroll a
 * local runner identity when every bound holds —
 * - the organization runs approvals in Auto mode,
 * - the caller is an owner,
 * - the enrollment is an `aih_m2m` binding that names a machine,
 * - that machine currently reports lanes running for this same owner, and
 * - every requested scope is one a live runner identity this owner created
 *   already holds.
 * Anything else — another member, a machine that does not report for this
 * owner, or a wider or different scope set — still asks a person.
 */
async function ownerMachineEnrollmentAutoApproves(
	context: BaseContext,
	input: {
		organizationId: string;
		/** The attested caller's Descope subject, matching `createdById`. */
		descopeUserId: string;
		/** The caller's canonical user id, matching a member `reportedBy`. */
		canonicalUserId: string | null;
		organizationMetadata: unknown;
		args: Record<string, unknown>;
	},
): Promise<boolean> {
	if (!input.canonicalUserId) return false;
	const organizationMetadata =
		input.organizationMetadata &&
		typeof input.organizationMetadata === "object" &&
		!Array.isArray(input.organizationMetadata)
			? (input.organizationMetadata as Record<string, unknown>)
			: {};
	const approvalMode =
		typeof organizationMetadata.defaultApprovalMode === "string"
			? organizationMetadata.defaultApprovalMode
			: WORK_DELEGATION_DEFAULTS.approvalMode;
	if (approvalMode !== "auto") return false;
	if (input.args.credentialBindingType !== "aih_m2m") return false;
	const argsMetadata =
		input.args.metadata &&
		typeof input.args.metadata === "object" &&
		!Array.isArray(input.args.metadata)
			? (input.args.metadata as Record<string, unknown>)
			: undefined;
	const machineName =
		typeof argsMetadata?.machineName === "string"
			? argsMetadata.machineName.trim().toLowerCase()
			: "";
	if (!machineName) return false;
	const requested = Array.isArray(input.args.scopes)
		? input.args.scopes.filter(
				(scope): scope is string => typeof scope === "string",
			)
		: [];
	if (requested.length === 0) return false;
	const [machines, owners, principals] = await Promise.all([
		listMachines(context.db, { orgId: input.organizationId }),
		listMachineOwners(context.db, { orgId: input.organizationId }),
		listExternalAgentPrincipals(context.db, {
			organizationId: input.organizationId,
			limit: 500,
		}),
	]);
	const machine = machines.find(
		(entry) => entry.machineName.toLowerCase() === machineName,
	);
	if (!machine?.online || machine.executors.length === 0) return false;
	const machineOwner = owners.get(machineName);
	if (
		machineOwner !== `user:${input.canonicalUserId}` &&
		machineOwner !== `user:${input.descopeUserId}`
	)
		return false;
	const heldScopes = new Set<string>();
	for (const principal of principals) {
		if (
			principal.status !== "active" ||
			principal.credentialBindingType !== "aih_m2m" ||
			principal.createdByType !== "user" ||
			principal.createdById !== input.descopeUserId ||
			principal.metadata?.provisionedBy !== "tedix-cli" ||
			!Array.isArray(principal.allowedScopes)
		)
			continue;
		for (const scope of principal.allowedScopes) heldScopes.add(scope);
	}
	return requested.every((scope) => heldScopes.has(scope));
}

const OWNER_MACHINE_ENROLLMENT_REASON =
	"The owner's own CLI enrolled this runner on a machine already reporting the owner's lanes, with scopes its live runner identities already hold (organization Auto rule).";

function ownerApprovalUrl(origin: string, id: string, enrollment: boolean) {
	return `${origin.replace(/\/+$/, "")}/work?tab=needs-you&type=approvals&approval=${id}`;
}

/**
 * An enrollment request parked before the Auto rule covered it is decided by
 * policy on retry: the pending row resolves as approved and is consumed in the
 * same step, so the card cannot later fire a second enrollment. Returns the
 * approved response, or undefined when the Auto rule does not hold — the
 * caller then reports the request the way it found it.
 */
async function policyDecidePendingEnrollment(
	context: BaseContext,
	approval: { id: string; orgId: string; payload: Record<string, unknown> },
	check: {
		organizationId: string;
		descopeUserId: string;
		canonicalUserId: string | null;
		organizationMetadata: unknown;
		work?: { id: string; version: number };
	},
	now: string,
	origin: string,
) {
	const stored = approval.payload;
	const storedArgs =
		stored.args &&
		typeof stored.args === "object" &&
		!Array.isArray(stored.args)
			? (stored.args as Record<string, unknown>)
			: {};
	if (
		!(await ownerMachineEnrollmentAutoApproves(context, {
			organizationId: check.organizationId,
			descopeUserId: check.descopeUserId,
			canonicalUserId: check.canonicalUserId,
			organizationMetadata: check.organizationMetadata,
			args: storedArgs,
		}))
	)
		return undefined;
	const resolved = await resolveApprovalRequest(context.db, approval.id, {
		status: "approved",
		resolvedBy: "policy",
		resolution: OWNER_MACHINE_ENROLLMENT_REASON,
	});
	if (!resolved) return undefined;
	const consumed = await consumeOwnerToolApproval(context.db, {
		id: approval.id,
		organizationId: approval.orgId,
		fingerprint:
			typeof stored.fingerprint === "string" ? stored.fingerprint : "",
		now,
		work: check.work,
	});
	if (!consumed) return undefined;
	return {
		approved: true,
		approvedUserId: "policy",
		evidence: await consumedApprovalEvidence(
			{
				description: resolved.description,
				resolvedBy: resolved.resolvedBy ?? "policy",
				resolvedAt: resolved.resolvedAt ?? now,
			},
			{
				presentation: "owner_request.v1",
				appSlug: typeof stored.appSlug === "string" ? stored.appSlug : null,
				toolId: typeof stored.toolId === "string" ? stored.toolId : null,
				requesterUserId:
					typeof stored.initiatedByUserId === "string"
						? stored.initiatedByUserId
						: null,
				argsDigest: await canonicalDigest(storedArgs),
			},
			now,
		),
		approvalRequestId: approval.id,
		status: "consumed",
		url: ownerApprovalUrl(origin, approval.id, true),
	};
}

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
	serviceOs.requestOwnerToolApproval.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		let workItemId = input.workItemId;
		let requestingAttemptId: string | undefined;
		let requestingWorkVersion: number | undefined;
		let requestingWorkScopeDigest: string | undefined;
		let approverUserId: string | undefined;
		if (input.requestingAgent) {
			const active = await resolveAuthorizedExternalAgentMcpSession(
				context.db,
				{
					organizationId: input.organizationId,
					...input.requestingAgent,
					now: new Date().toISOString(),
				},
			);
			if (
				!active ||
				(input.target.transport !== "rpc" &&
					input.target.transport !== "mcp") ||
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
			if (
				!admittedWork ||
				(workItemId && workItemId !== admittedWork.workItemId)
			)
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
			approverUserId =
				admittedWork.reviewerId ?? admittedWork.accountableOwnerId;
			if (approverUserId === input.requestingAgent.principalId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"An agent cannot approve its own call",
				);
		}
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
		if (egress) {
			const organization = await getOrganizationById(
				context.db,
				input.organizationId,
			);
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
					: "Tool approval requests require an active organization owner or admin",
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
		const requestingUserId = input.userId ?? "";
		const enrollment = isExternalAgentEnrollment(input.target);
		const approvalUrl = (id: string) =>
			ownerApprovalUrl(origin, id, enrollment);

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
			});
		const fingerprint = await fingerprintFor(input);
		const now = new Date().toISOString();
		if (input.approvalRequestId) {
			const approval = await getApprovalRequestById(
				context.db,
				input.approvalRequestId,
			);
			if (
				!approval ||
				approval.orgId !== input.organizationId ||
				approval.actionType !== "mcp.tool_call" ||
				typeof approval.payload.fingerprint !== "string"
			) {
				if (enrollment)
					return {
						approved: false,
						approvalRequestId: input.approvalRequestId,
						status: "missing",
						url: approvalUrl(input.approvalRequestId),
					};
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Approval request not found in this organization",
				);
			}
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
				(approval.payload.fingerprint !== fingerprint &&
					(workspaceConnection ||
						(!useDispatchHash && typeof storedTarget.configHash !== "string") ||
						canonicalJson(storedIdentity) !== canonicalJson(callIdentity)))
			) {
				const differences = ownerToolCallDifferences(
					storedIdentity,
					callIdentity,
				);
				throw createError(
					ErrorCodes.FORBIDDEN,
					`Approval ${approval.id} is for a different call (${differences.join(", ") || "bindings"} differ); request a new approval`,
				);
			}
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
			if (input.requestingAgent) {
				const requester = stored.requestingAgent as
					| Record<string, unknown>
					| undefined;
				if (
					requester?.principalId !== input.requestingAgent.principalId ||
					stored.workItemId !== workItemId ||
					typeof stored.requestingAttemptId !== "string"
				)
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Approval belongs to a different Work or requesting agent",
					);
				const execution = stored.execution as
					| Record<string, unknown>
					| undefined;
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
			// A policy-bound approval can be consumed only while the exact
			// owner-reviewed rule still matches. The gateway must independently
			// verify the current mount and credential before dispatch.
			if (Object.hasOwn(storedTarget, "tenantPolicyBinding")) {
				const binding = storedTarget.tenantPolicyBinding;
				if (!binding || typeof binding !== "object" || Array.isArray(binding))
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Tool policy binding is invalid",
					);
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
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Tool policy binding is invalid",
					);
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
			// An enrollment parked before the Auto rule covered it is decided by
			// policy on retry instead of waiting out a human decision.
			if (
				approval.status === "pending" &&
				input.directUserCall &&
				enrollment &&
				requester?.role === "owner" &&
				typeof input.userId === "string"
			) {
				const decided = await policyDecidePendingEnrollment(
					context,
					approval,
					{
						organizationId: input.organizationId,
						descopeUserId: input.userId,
						canonicalUserId: requester.userId ?? null,
						organizationMetadata: organization?.metadata,
						work: approvalWork,
					},
					now,
					origin,
				);
				if (decided) return decided;
			}
			const approverId = approval.resolvedBy?.replace(/^user:/, "");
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
						(input.target.requiredRole !== "owner" ||
							approver.role === "owner")) &&
				((await consumeOwnerToolApproval(context.db, {
					id: approval.id,
					organizationId: input.organizationId,
					fingerprint: approval.payload.fingerprint,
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
							approvedUserId: approval.resolvedBy!.replace(/^user:/, ""),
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
						  (execution?.status === "executed" ||
								execution?.status === "failed")
						? execution.status
						: approval.status === "approved" &&
							  typeof stored.consumedAt === "string"
							? "consumed"
							: approval.status,
				url: approvalUrl(approval.id),
			};
		}
		// A retry of the same refused call reuses its open request.
		const pending = await findPendingOwnerToolApproval(context.db, {
			organizationId: input.organizationId,
			fingerprint,
			now,
		});
		if (pending) {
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
								organizationMetadata: organization?.metadata,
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
		// One open card per agent, tool and Work: a retry from a later
		// Attempt or Work revision, or with other arguments, gets the card
		// already waiting. It moves to the current Attempt so this run parks
		// on it; approving still runs only the call the card shows.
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
					fingerprint: await fingerprintFor({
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
		// Enrollment stays human-reserved except for the Auto rule's own-machine
		// case: the owner's CLI on a machine already reporting the owner's lanes,
		// asking for no scope another live runner identity of theirs lacks. The
		// decision is recorded as a settled approval row, resolvedBy "policy".
		if (
			input.directUserCall &&
			enrollment &&
			!input.requestingAgent &&
			!egress &&
			requester?.role === "owner" &&
			typeof input.userId === "string" &&
			(await ownerMachineEnrollmentAutoApproves(context, {
				organizationId: input.organizationId,
				descopeUserId: input.userId,
				canonicalUserId: requester.userId ?? null,
				organizationMetadata: organization?.metadata,
				args: input.args,
			}))
		) {
			const organizationName = organization!.name || organization!.slug;
			const reason = OWNER_MACHINE_ENROLLMENT_REASON;
			const description = `Enroll this runner in ${organizationName} for ${requester.name || "the requesting organization member"}. ${reason}`;
			const anchor = await getApprovalAnchor(context.db, input.organizationId);
			const id = crypto.randomUUID();
			if (anchor)
				await createApprovalRequestWithAudit(
					context.db,
					{
						id,
						orgId: input.organizationId,
						tediId: anchor.id,
						actionType: "mcp.tool_call",
						description,
						payload: {
							kind: "mcp_tool_call",
							initiatedByUserId: input.userId,
							appSlug: input.appSlug,
							toolId: input.toolId,
							target: input.target,
							args: input.args,
							fingerprint,
							approvalRule: "owner_machine_enrollment",
							approvalReason: reason,
							...(workItemId ? { workItemId } : {}),
						},
						createdAt: now,
						expiresAt: now,
						automaticApproval: { tediId: "policy", reason },
					},
					{
						organizationId: input.organizationId,
						actorId: input.userId,
						actorType: "user",
						action: "approval.approved",
						resourceType: "approval_request",
						resourceId: id,
						metadata: {
							source: "mcp.gateway",
							resolvedBy: "policy",
							appSlug: input.appSlug,
							toolId: input.toolId,
							approvalRule: "owner_machine_enrollment",
							approvalReason: reason,
						},
					},
				);
			return {
				approved: true,
				...(anchor ? { approvalRequestId: id } : {}),
				status: "policy",
				url: anchor ? approvalUrl(id) : origin,
				evidence: await consumedApprovalEvidence(
					{
						description,
						resolvedBy: "policy",
						resolvedAt: now,
					},
					{
						presentation: "owner_request.v1",
						appSlug: input.appSlug,
						toolId: input.toolId,
						requesterUserId: input.userId ?? null,
						argsDigest: await canonicalDigest(input.args),
					},
					now,
				),
			};
		}
		// Never park a skill start that the API would refuse after approval.
		const skill = isSkillStart(input.target)
			? await skillForStart(context, input.organizationId, input.args)
			: undefined;
		if (isSkillStart(input.target) && !skill)
			throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		const title = ownerToolApprovalTitle(
			input.toolId,
			skill?.title,
			input.args,
		);
		const app = input.appSlug.replace(/[-_]+/g, " ");
		const organizationName = organization!.name || organization!.slug;
		const workspaceReadActor = workspaceRead?.actor;
		const workspaceTediId =
			workspaceReadActor?.kind === "tedi"
				? workspaceReadActor.tediId
				: undefined;
		// People read this in the approval; name the tedi, never show its id.
		const workspaceTedi = workspaceTediId
			? await getTediByIdForOrganization(
					context.db,
					workspaceTediId,
					input.organizationId,
				)
			: undefined;
		const requestedFor = workspaceTediId
			? workspaceTedi?.displayName || workspaceTedi?.name || "a tedi"
			: workspaceReadActor?.kind === "schedule"
				? "a scheduled workspace read"
				: requester?.name || "the requesting organization member";
		// The anchor supplies the existing approval queue's FK, never tedi authority.
		const anchor = await getApprovalAnchor(
			context.db,
			input.organizationId,
			approverUserId,
		);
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
				description: egress
					? `Fetch ${egress.url} once for this turn. This run read sensitive data at ${egress.latchedAt}. The sensitive-data lock stays on; other egress remains blocked.`
					: enrollment
						? `Enroll this runner in ${organizationName} for ${requestedFor}. After approval, run the same tedix agent start command again to finish enrollment on that machine.`
						: `${title}. In ${app} for ${requestedFor} (${organizationName}). ${input.target.requiredRole === "owner" ? "Only an owner can run this tool. " : input.target.requiredRole === "admin_or_owner" ? "Only an owner or admin can run this tool. " : ""}Nothing has run yet; approving runs this exact call once.`,
				payload: {
					kind: "mcp_tool_call",
					...(input.userId
						? { initiatedByUserId: input.userId }
						: { workspaceReadActor: workspaceRead!.actor }),
					appSlug: input.appSlug,
					toolId: input.toolId,
					target: input.target,
					args: input.args,
					fingerprint,
					...(input.requestingAgent
						? {
								requestingAgent: input.requestingAgent,
								requestingAttemptId,
								requestingWorkVersion,
								requestingWorkScopeDigest,
								approverUserId,
							}
						: {}),
					...(workItemId ? { workItemId } : {}),
				},
				createdAt: now,
				expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
			},
			{
				organizationId: input.organizationId,
				actorId:
					input.requestingAgent?.principalId ??
					input.userId ??
					workspaceTediId ??
					`workspace-agent:${input.target.conversationId}`,
				actorType: input.requestingAgent
					? "external_agent"
					: input.userId
						? "user"
						: workspaceTediId
							? "tedi"
							: "service",
				action: "approval.requested",
				resourceType: "approval_request",
				resourceId: id,
				metadata: {
					source: "mcp.gateway",
					appSlug: input.appSlug,
					toolId: input.toolId,
					...(egress ? { sensitiveDataEgress: egress } : {}),
				},
			},
		);
		return {
			approved: false,
			approvalRequestId: id,
			status: "pending",
			url: approvalUrl(id),
		};
	});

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
