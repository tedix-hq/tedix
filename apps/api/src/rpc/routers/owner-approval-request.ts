import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { SensitiveDataEgressApprovalSchema } from "@tedix/api-contract/schemas/sensitive-data-latch";
import { PLATFORM_APPROVAL_TRANSPORT } from "@tedix/api-contract/schemas/work-platform-approval";
import type {
	RequestOwnerToolApprovalInputSchema,
	RequestOwnerToolApprovalResponseSchema,
} from "@tedix/api-contract/schemas/mcp-governance";
import {
	createApprovalRequestWithAudit,
	resolveApprovalRequest,
} from "@tedix/db/queries/approvals";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import {
	consumeOwnerToolApproval,
	cancelPendingApprovalRequest,
	findPendingAgentToolApproval,
	findPendingOwnerToolApproval,
	getApprovalAnchor,
	rebindPendingAgentToolApproval,
} from "@tedix/db/queries/owner-tool-approval-execution";
import { getMemberByUserId } from "@tedix/db/queries/organization-members";
import {
	findAgentApprovalWork,
	getRecordedWorkItemAttempt,
} from "@tedix/db/queries/work-items/attempt-reads";
import { getScopedWorkItem } from "@tedix/db/queries/work-items/factory-state";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { getRunSensitiveDataLatch } from "@tedix/db/queries/sensitive-data-latch";
import { canonicalDigest, canonicalJson } from "../../lib/blueprint-digest";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { createError, ErrorCodes } from "../orpc";
import { TenantToolPolicyBoundDescriptorSchema } from "@tedix/api-contract/schemas/tenant-tool-policy";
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
import { mayDecideWorkspaceConnection } from "../../services/os-app-connection";
import type { z } from "zod";
import type { BaseContext } from "../orpc";
import { assertGatewayOrganization } from "./mcp-governance-context";
import { resolveTenantToolPolicyForGateway } from "./tenant-policy-resolution";
import {
	consumedApprovalEvidence,
	ownerToolApprovalTitle,
	ownerToolCallDifferences,
	ownerToolCallIdentity,
	workApprovalScopeDigest,
} from "./owner-tool-call-identity";

const LIVE_ATTEMPT_STATES = new Set([
	"queued",
	"running",
	"waiting",
	"retrying",
]);

/** The skill a gateway skill start names, read only inside the gateway organization. */
export async function skillForStart(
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

type OwnerApprovalInput = z.infer<typeof RequestOwnerToolApprovalInputSchema>;
type OwnerApprovalResponse = z.infer<
	typeof RequestOwnerToolApprovalResponseSchema
>;
type OwnerApprovalOrganization = NonNullable<
	Awaited<ReturnType<typeof getOrganizationById>>
>;
type OwnerApprovalRecord = NonNullable<
	Awaited<ReturnType<typeof getApprovalRequestById>>
>;

/** The Work and approver an agent's exact-call request is bound to. */
interface RequestingAgentWork {
	workItemId: string | undefined;
	requestingAttemptId: string | undefined;
	requestingWorkVersion: number | undefined;
	requestingWorkScopeDigest: string | undefined;
	approverUserId: string | undefined;
}

/** Who is asking and where the approval is shown, after the caller checks. */
interface OwnerApprovalCaller {
	egress: z.infer<typeof SensitiveDataEgressApprovalSchema> | null;
	requester: Awaited<ReturnType<typeof getMemberByUserId>>;
	workspaceConnection: boolean;
	organization: OwnerApprovalOrganization;
	origin: string;
}

/** Everything the later stages need about one request. */
interface OwnerApprovalCall {
	context: BaseContext;
	input: OwnerApprovalInput;
	agent: RequestingAgentWork;
	caller: OwnerApprovalCaller;
	enrollment: boolean;
	requestingUserId: string;
	fingerprint: string;
	now: string;
	fingerprintFor: (call: { target: unknown; args: unknown }) => Promise<string>;
	approvalUrl: (id: string) => string;
}

/** The request is decided here, or the next stage continues. */
type StageResult = OwnerApprovalResponse | undefined;

export async function handleOwnerToolApprovalRequest(
	context: BaseContext,
	input: OwnerApprovalInput,
): Promise<OwnerApprovalResponse> {
	if (input.target.transport === PLATFORM_APPROVAL_TRANSPORT)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Platform calls use the Work approval route",
		);
	await assertGatewayOrganization(context, input.organizationId);
	const agent = await resolveRequestingAgentWork(context, input);
	const caller = await checkOwnerApprovalCaller(context, input);
	const readAllowed = await checkWorkspaceConnectionRead(
		context,
		input,
		caller,
	);
	if (readAllowed) return readAllowed;
	const enrollment = isExternalAgentEnrollment(input.target);
	const selfAuthorized = authorizeDirectUserCall(input, caller, enrollment);
	if (selfAuthorized) return selfAuthorized;
	const call = await buildOwnerApprovalCall(
		context,
		input,
		agent,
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
		});
	return {
		context,
		input,
		agent,
		caller,
		enrollment,
		requestingUserId,
		fingerprint: await fingerprintFor(input),
		now: new Date().toISOString(),
		fingerprintFor,
		approvalUrl: (id) => ownerApprovalUrl(caller.origin, id, enrollment),
	};
}

/** Existing request reuse: a call that names the approval it retries. */
async function settleRequestedApproval(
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

/**
 * Enrollment auto-approval: an enrollment parked before the Auto rule covered
 * it is decided by policy on retry instead of waiting out a human decision.
 */
async function decidePendingEnrollmentOnRetry(
	call: OwnerApprovalCall,
	approval: OwnerApprovalRecord,
	approvalWork: { id: string; version: number } | undefined,
): Promise<StageResult> {
	const { context, input, caller, now } = call;
	const { requester, organization, origin } = caller;
	if (
		approval.status === "pending" &&
		input.directUserCall &&
		call.enrollment &&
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
				organizationMetadata: organization.metadata,
				work: approvalWork,
			},
			now,
			origin,
		);
		if (decided) return decided;
	}
	return undefined;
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
				  (execution?.status === "executed" || execution?.status === "failed")
				? execution.status
				: approval.status === "approved" &&
					  typeof stored.consumedAt === "string"
					? "consumed"
					: approval.status,
		url: approvalUrl(approval.id),
	};
}

/** Existing request reuse: a retry of the same refused call reuses its open request. */
async function reusePendingApproval(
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
async function reuseAgentApproval(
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

/**
 * Enrollment auto-approval: enrollment stays human-reserved except for the
 * Auto rule's own-machine case: the owner's CLI on a machine already reporting
 * the owner's lanes, asking for no scope another live runner identity of theirs
 * lacks. The decision is recorded as a settled approval row, resolvedBy "policy".
 */
async function autoApproveOwnerEnrollment(
	call: OwnerApprovalCall,
): Promise<StageResult> {
	const { context, input, agent, caller, enrollment, fingerprint, now } = call;
	const { workItemId } = agent;
	const { egress, requester, organization, origin } = caller;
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
			organizationMetadata: organization.metadata,
			args: input.args,
		}))
	) {
		const organizationName = organization.name || organization.slug;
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
			url: anchor ? call.approvalUrl(id) : origin,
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
	return undefined;
}

/** Approval creation: park the call on a new card, then answer with its link. */
async function createOwnerApprovalRequest(
	call: OwnerApprovalCall,
): Promise<OwnerApprovalResponse> {
	const { context, input, agent, caller, enrollment, fingerprint, now } = call;
	const {
		workItemId,
		requestingAttemptId,
		requestingWorkVersion,
		requestingWorkScopeDigest,
		approverUserId,
	} = agent;
	const { egress, requester, organization } = caller;
	// Never park a skill start that the API would refuse after approval.
	const skill = isSkillStart(input.target)
		? await skillForStart(context, input.organizationId, input.args)
		: undefined;
	if (isSkillStart(input.target) && !skill)
		throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
	const title = ownerToolApprovalTitle(input.toolId, skill?.title, input.args);
	const app = input.appSlug.replace(/[-_]+/g, " ");
	const organizationName = organization.name || organization.slug;
	const workspaceRead = context.workspaceConnectionRead;
	const workspaceReadActor = workspaceRead?.actor;
	const workspaceTediId =
		workspaceReadActor?.kind === "tedi" ? workspaceReadActor.tediId : undefined;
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
		url: call.approvalUrl(id),
	};
}
