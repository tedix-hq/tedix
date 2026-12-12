import { getApiClient } from "../lib/api-client";
import { AGENT_BROWSER_CHAT_TOOLS } from "@tedix/api-contract/schemas/agent-browser-chat";
import { SAVED_GATEWAY_VERIFICATION_TOOL } from "@tedix/api-contract/schemas/dispatcher-health";
import { isExternalAgentEnrollment } from "@tedix/api-contract/utils/owner-tool-execution";
import { declaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import { isGeneratedHomeTool } from "./home-surface-tools";
import { getInternalApiClient } from "@tedix/api-client/internal";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { resolveFreshExternalAgentAihAuthority } from "../aih-m2m-scope-context";
import { prepareMachineProviderProof } from "./tenant-machine-probe";
import { resolveMultiOrgToolTarget } from "./multi-org-tool-target";
import { sanitizeToolName } from "@cloudflare/codemode";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	evaluateOrganizationApprovalPolicy,
	organizationApprovalRisk,
} from "@tedix/api-contract/utils/organization-approval-policy";
import {
	builtinToolPolicyMetadata,
	reviewedConnectedEffect,
	decideAutonomousAction,
	humanReservedActionClasses,
	isPlatformCriticalActionType,
	isWorkItemPurposeRepairCall,
	type DelegationAutonomyPolicy,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { decideAutoApproval } from "@tedix/api-contract/utils/approval-policy";
import { isInternalWorkAttemptMessage } from "@tedix/api-contract/utils/kernel-write-approval";
import { AgentLifecycleEndpointSchema } from "@tedix/api-contract/schemas/mcp-governance";
import {
	ToolActionTypeSchema,
	type ToolAnnotations,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	sensitiveDataLatchRefusal,
	SensitiveDataEgressApprovalSchema,
} from "@tedix/api-contract/schemas/sensitive-data-latch";
import { exactEgressFetchUrl } from "./exact-egress-fetch";
import {
	callerRunRef,
	type LatchLookup,
	lookupSensitiveDataLatch,
} from "./sensitive-data-latch";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	clientDeclaresFormElicitation,
	isModernMcpRequest,
} from "@tedix/mcp-shared/protocol";
import { clientSupportsTasks } from "@tedix/mcp-shared/tasks";
import { preDispatchUnavailableToolResult } from "@tedix/mcp-shared/tool-result";
import {
	connectedProviderId,
	resolveMcpToolNamespace,
} from "@tedix/mcp-shared/auth/tool-scopes";
import { normalizeCallerIdentity } from "./caller-identity";
import { hashArguments, hashValue } from "@tedix/agent-governance/hash";
import { APPROVAL_REASON_MAX_LENGTH } from "@tedix/agent-governance/types";
import {
	buildApprovalInputRequest,
	resolveRequestStateKey,
	verifyRequestState,
	readInputResponses,
	buildInputRequiredResult,
} from "./mrtr";
import type { AppTool, ServerContext } from "./server-context";
import { resolveToolRiskPolicy } from "./tool-risk-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type ApprovalContext,
	type ApprovalTool,
	type DestructiveApprovalOptions,
	approvalFailure,
	callerActorId,
	approvalArgsHash,
	reportApprovalEvidence,
	emitGovernanceAuditEvent,
	callerIsUserPrincipalPath,
} from "./governance";
import {
	isTedixOwnedChannelPublishBoundary,
	readApprovalPolicy,
	readConfiguredApprovalPolicy,
	thirdPartyTransport,
	requiresExplicitThirdPartyApprovalPolicy,
	tryResolveApprovalGrant,
	resolveActionTypeOptIn,
	resolveWorkItemAuthorization,
} from "./approval-policy";
import {
	isOwnerApprovalReplayCall,
	ownerToolApproval,
	isHomeApprovalCall,
	resolveTrustedRecipientSkip,
} from "./owner-tool-approval";

/** Presentation only: keep the stored schema intact for upstream argument stripping. */
export function withDestructiveApprovalSchema(
	tool: Pick<AppTool, "inputSchema">,
	annotations: ToolAnnotations | undefined,
): AppTool["inputSchema"] {
	if (annotations?.destructiveHint !== true) return tool.inputSchema;
	return {
		...tool.inputSchema,
		properties: {
			confirmDestructive: {
				type: "boolean",
				description:
					"Explicit confirmation of this action under existing user authorization. Set true only when authorized and provide a non-empty reason. Does not bypass scope or approval policy.",
			},
			reason: {
				type: "string",
				description:
					"Non-empty explanation of the authorization for this action, required when confirmDestructive is true.",
			},
			...tool.inputSchema.properties,
		},
	};
}

/**
 * Remove Tedix-only stateless approval fields before dispatching tool input.
 *
 * External and MCP-backed tools can accept these fields through the gateway's
 * lenient validation so Code Mode can authorize a destructive call, but their
 * upstream schemas do not know about Tedix governance. Preserve any field the
 * tool explicitly declares because it is then part of the tool's real input
 * contract rather than only a gateway approval envelope.
 */
export function stripDestructiveApprovalArgs(
	tool: Pick<AppTool, "inputSchema">,
	args: Record<string, unknown>,
): Record<string, unknown> {
	const properties = tool.inputSchema.properties ?? {};
	const stripConfirmation = !Object.hasOwn(properties, "confirmDestructive");
	const stripReason = !Object.hasOwn(properties, "reason");
	if (!stripConfirmation && !stripReason) return args;

	const executionArgs = { ...args };
	if (stripConfirmation) delete executionArgs.confirmDestructive;
	if (stripReason) delete executionArgs.reason;
	return executionArgs;
}

/**
 * Binding for an elicited approval on a direct tool call, so an answer given
 * for one call cannot approve another. The signed `requestState` carries it
 * and the retry must produce the same value. It covers the tool id and the
 * call's arguments without the approval-only fields a client may add on the
 * retry (`confirmDestructive` and `reason`, unless the tool declares them as
 * real input); `requestState` and the input responses travel in `_meta`,
 * never in the arguments. Code Mode binds its program source and inner
 * arguments instead.
 *
 * `requestBindingArgsHash` is the change record's `argsHash` of this call:
 * `hashArguments` of the arguments as sent, approval-only fields included,
 * because the record hashes those. A retry passes the binding only when it
 * differs from the approved call in those fields alone, so the approval
 * covered exactly the recorded call.
 */
export async function textToolRequestBinding(
	tool: Pick<AppTool, "toolId" | "inputSchema">,
	args: Record<string, unknown>,
): Promise<{ requestBinding: string; requestBindingArgsHash: string }> {
	return {
		requestBinding: await hashValue([
			"tedix.tool-call-approval-binding.v1",
			tool.toolId,
			await hashArguments(stripDestructiveApprovalArgs(tool, args)),
		]),
		requestBindingArgsHash: await hashArguments(args),
	};
}

function approvalReason(content: unknown): string | null {
	if (!content || typeof content !== "object" || Array.isArray(content)) {
		return null;
	}
	const record = content as Record<string, unknown>;
	if (isRecord(record.content)) return approvalReason(record.content);
	if (isRecord(record.approval)) return approvalReason(record.approval);
	const reason = record.reason;
	return typeof reason === "string" && reason.trim().length > 0
		? reason.trim()
		: null;
}

function evidenceReason(reason: string): string {
	return reason.slice(0, APPROVAL_REASON_MAX_LENGTH);
}

/**
 * Is the destructive caller an agent (including a verified coding session),
 * or a modern client that declared the tasks extension?
 *
 * Stateless transports drop standalone server requests. Agent callers resolve
 * approvals through the synchronous-MRTR `input_required` round-trip.
 */
function callerIsAgent(
	agent: ApprovalContext,
	extra: { _meta?: Record<string, unknown> } | undefined,
): boolean {
	const authType = agent.callerIdentity?.authType;
	if (
		authType === "tedi" ||
		authType === "service" ||
		authType === "external_agent"
	)
		return true;
	// Clients declaring the tasks extension can resolve approval round-trips.
	const meta = extra?._meta;
	if (!meta) return false;
	const caps = (meta as Record<string, unknown>)[
		MCP_CLIENT_CAPABILITIES_META_KEY
	];
	if (typeof caps !== "object" || caps === null) return false;
	return clientSupportsTasks(meta);
}

/**
 * One retry after a short pause for the API lookups behind a skill's
 * manifest approval. A single dropped request or overloaded database read
 * used to fail the whole run as "authorization unavailable".
 */
async function retryOnceOnTransientFailure<T>(
	call: () => Promise<T>,
	delayMs = 250,
): Promise<T> {
	try {
		return await call();
	} catch {
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		return call();
	}
}

/**
 * Is the serving connection the modern (2026-07-28) revision? On a modern
 * connection `server.elicitInput()` is illegal (server→client requests are
 * removed — SEP-2260/2322), so the destructive gate MUST request approval via
 * the 2026-native `input_required` round-trip instead. Read from the request's
 * own `_meta` envelope (the transport requires it on every modern request).
 */
function servingConnectionIsModern(
	extra: { _meta?: Record<string, unknown> } | undefined,
): boolean {
	return isModernMcpRequest(extra?._meta);
}

export async function requireDestructiveToolApproval(
	agent: ApprovalContext,
	tool: ApprovalTool,
	annotations?: ToolAnnotations | null,
	options?: DestructiveApprovalOptions,
): Promise<CallToolResult | null> {
	const selected = resolveMultiOrgToolTarget(agent, tool);
	if (selected) {
		// Bind every governance read, receipt and API assertion to the same target.
		agent = {
			...agent,
			app: agent.app
				? { ...agent.app, organizationId: selected.organizationId }
				: undefined,
			callerIdentity: agent.callerIdentity
				? {
						...agent.callerIdentity,
						organizationId: selected.organizationId,
						tediId: undefined,
					}
				: undefined,
			apiClient: getApiClient({
				serviceFetch: agent.env!.API_SERVICE,
				orgId: selected.organizationId,
			}),
		};
	}
	// Sensitive-data latch. Read once per call, only when a run is involved.
	// An ordinary Home approval cannot override the latch: its approver may
	// not have known about the sensitive read. Only the bound fetch card can.
	const replayEgress = isOwnerApprovalReplayCall(agent, options)
		? SensitiveDataEgressApprovalSchema.safeParse(
				options?.extra?._meta?.["com.tedix/sensitiveDataEgress"],
			)
		: undefined;
	if (
		isOwnerApprovalReplayCall(agent, options) &&
		options?.extra?._meta?.["com.tedix/sensitiveDataEgress"] !== undefined &&
		!replayEgress?.success
	)
		return approvalFailure("Invalid sensitive-data fetch approval binding.");
	const latchRunRef =
		callerRunRef(agent.callerIdentity) ??
		(replayEgress?.success ? replayEgress.data.runRef : null);
	let latchLookup: Promise<LatchLookup> | undefined;
	const sensitiveLatch = (): Promise<LatchLookup> =>
		(latchLookup ??= latchRunRef
			? lookupSensitiveDataLatch(agent, latchRunRef)
			: Promise.resolve({ status: "clear" }));
	const organizationApproval = async (): Promise<CallToolResult | null> => {
		try {
			const organizationId = agent.app?.organizationId;
			const policy = organizationId
				? await agent.apiClient?.mcpGovernance?.resolveAgentTransportPolicy?.({
						organizationId,
						...(agent.callerIdentity?.tediId
							? { tediId: agent.callerIdentity.tediId }
							: {}),
					})
				: undefined;
			if (
				!organizationId ||
				!policy?.approvalPolicy ||
				!evaluateOrganizationApprovalPolicy({
					policy: policy.approvalPolicy,
					organizationId,
					subject: "runtime",
					actionKind: "mcp.tool_call",
					riskLevel: organizationApprovalRisk(
						options?.nativePolicyCandidate?.effect.riskTier ??
							options?.tenantPolicyCandidate?.effect.riskTier ??
							resolveToolRiskPolicy({ meta: tool.meta ?? null })?.riskTier,
					),
					toolSlug: `${agent.appSlug}.${tool.toolId}`,
				}).automaticApprovalAllowed
			)
				return approvalFailure(
					"The organization approval policy requires a named decision; automatic approval is unavailable.",
				);
		} catch {
			return approvalFailure(
				"The organization approval policy could not be checked; no action was approved.",
			);
		}
		return null;
	};
	// All automatic paths share the same latch decision and durable reason writer.
	const automaticApproval = async (
		reason = "automatic approval eligibility check",
		ruleId?: string,
		metadata?: Record<string, unknown>,
		queueRow?: { inWorkHistory?: boolean },
	): Promise<CallToolResult | null> => {
		if (ruleId) {
			const blocked = await organizationApproval();
			if (blocked) return blocked;
		}
		const lookup = await sensitiveLatch();
		const decision = decideAutoApproval({
			kind: "gateway",
			eligible: true,
			reason,
			ruleId: ruleId ?? "eligibility_check",
			sensitiveData: lookup.status,
		});
		if (!decision.autoApprove) {
			const latchedAt =
				lookup.status === "latched" ? lookup.latch.latchedAt : null;
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				decision.reason,
				{ runRef: latchRunRef, latchedAt },
			);
			return lookup.status === "latched"
				? approvalFailure(
						sensitiveDataLatchRefusal(
							lookup.latch,
							`Action "${tool.toolId}" (automatic approval)`,
						),
					)
				: preDispatchUnavailableToolResult(
						"sensitive_data_latch_unavailable",
						"The run's sensitive-data lock could not be checked, so this action was not approved automatically; no side effect was executed.",
						5,
					);
		}
		if (!ruleId) return null;
		// Runner bookkeeping and Work Item changes allowed by platform default
		// keep the gateway audit event and policy evidence; nobody reviews an
		// approval queue row for each status update or comment, and Work keeps
		// its own history. One organization had written 204k such rows.
		const skipQueueRow =
			queueRow?.inWorkHistory === true ||
			(tool.config?.transport === "rpc" &&
				typeof tool.config.endpoint === "string" &&
				[
					"workAgentSessions/report",
					"dispatcherHealth/report",
					"workItems/updateSpecification",
					"agentTurnTriage/recordSessionFeedback",
					"workAgentSessions/recordEvents",
					"machines/claimToolCalls",
				].includes(tool.config.endpoint));
		let policyApprovalRequestId: string | undefined;
		try {
			if (
				!skipQueueRow &&
				agent.app?.organizationId &&
				agent.apiClient?.mcpGovernance?.recordPolicyToolApproval
			) {
				const receipt =
					await agent.apiClient.mcpGovernance.recordPolicyToolApproval({
						organizationId: agent.app.organizationId,
						appSlug: agent.appSlug ?? "",
						toolId: tool.toolId,
						reason: decision.reason,
						operationId: ruleId,
						...(agent.callerIdentity?.userId
							? { userId: agent.callerIdentity.userId }
							: {}),
						...(agent.callerIdentity?.tediId
							? { tediId: agent.callerIdentity.tediId }
							: {}),
						...(agent.callerIdentity?.externalAgentPrincipalId
							? {
									externalAgentPrincipalId:
										agent.callerIdentity.externalAgentPrincipalId,
								}
							: {}),
					});
				if (!receipt.approvalRequestId)
					throw new Error("Approval record unavailable");
				policyApprovalRequestId = receipt.approvalRequestId;
			}
		} catch {
			return preDispatchUnavailableToolResult(
				"automatic_approval_record_unavailable",
				"The automatic approval could not be recorded; no side effect was executed.",
				5,
			);
		}
		emitGovernanceAuditEvent(
			agent,
			tool,
			"destructive_approved",
			decision.reason,
			{ resolvedBy: "policy", approvalRule: ruleId, ...metadata },
		);
		// The rule decided; nobody was shown anything. The legacy agent path is
		// the caller's own confirmation, so the caller is its approver.
		const legacy = ruleId === "legacy_agent_confirmation";
		const candidate =
			ruleId === "native_policy"
				? options?.nativePolicyCandidate
				: ruleId === "tenant_policy"
					? options?.tenantPolicyCandidate
					: undefined;
		reportApprovalEvidence(options, {
			kind: legacy ? "legacy_agent_confirmation" : "policy",
			approverId: legacy ? callerActorId(agent) : `policy:${ruleId}`,
			approvedAt: new Date().toISOString(),
			...(policyApprovalRequestId
				? { approvalRequestId: policyApprovalRequestId }
				: {}),
			singleUse: false,
			policy: {
				ruleId,
				...(candidate
					? {
							revisionId: candidate.revisionId,
							ruleDigest: candidate.ruleDigest,
							descriptorDigest: candidate.descriptorDigest,
						}
					: {}),
			},
		});
		return null;
	};
	if (latchRunRef && tool.publicEgress === true) {
		const lookup = await sensitiveLatch();
		if (lookup.status === "unavailable")
			return preDispatchUnavailableToolResult(
				"sensitive_data_latch_unavailable",
				"The run's sensitive-data lock could not be checked; this action sends data outside the organization, so it was not executed.",
				5,
			);
		if (lookup.status === "latched") {
			const url = exactEgressFetchUrl(tool.config, options?.args ?? {});
			if (
				url &&
				annotations?.readOnlyHint === true &&
				annotations.destructiveHint !== true &&
				lookup.active === true &&
				lookup.exactFetchApprovalEnabled === true &&
				options?.tenantPolicyCandidate?.effect.disposition !== "deny" &&
				options?.nativePolicyCandidate?.effect.disposition !== "deny"
			) {
				const binding = {
					runRef: latchRunRef,
					latchedAt: lookup.latch.latchedAt,
					url,
					configHash: await sha256Hex(JSON.stringify(tool.config ?? {})),
				};
				if (
					replayEgress?.success &&
					JSON.stringify(replayEgress.data) !== JSON.stringify(binding)
				)
					return approvalFailure(
						"The approved fetch or sensitive-data lock changed.",
					);
				const approval = await ownerToolApproval(agent, tool, {
					...options,
					sensitiveDataEgress: binding,
				});
				if (approval !== undefined) return approval;
			}
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				"sensitive_data_latch:public_egress",
				{ runRef: latchRunRef, latchedAt: lookup.latch.latchedAt },
			);
			return approvalFailure(
				sensitiveDataLatchRefusal(lookup.latch, `Action "${tool.toolId}"`),
			);
		}
	}
	if (replayEgress?.success)
		return approvalFailure(
			"The exact fetch approval is no longer valid for this run or tool.",
		);
	const homeApprovalId =
		options?.extra?._meta?.["com.tedix/homeApprovalRequestId"];
	const homeUserId =
		agent.callerIdentity?.userId ?? agent.callerIdentity?.approvedHomeUserId;
	if (
		isHomeApprovalCall(agent, options) &&
		typeof homeApprovalId === "string" &&
		agent.app?.organizationId
	) {
		try {
			let toolName = options?.toolName ?? tool.toolId;
			const storedName =
				options?.extra?._meta?.["com.tedix/homeApprovalToolName"];
			if (storedName !== undefined) {
				const namespace = resolveMcpToolNamespace(
					tool,
					agent.appMetadata?.mcpConfig?.codeModeNamespaces as
						| Record<string, string>
						| undefined,
				);
				const method = sanitizeToolName(
					tool.toolId.includes("__")
						? tool.toolId.split("__").slice(1).join("__")
						: tool.toolId,
				);
				// A native replay may name its stored Code Mode callable, but only
				// when the current server tool projects to that exact identity.
				if (storedName !== `${namespace}.${method}`)
					return approvalFailure(
						"Home approval tool identity does not match this call.",
					);
				toolName = storedName;
			}
			const approval =
				await agent.apiClient?.mcpGovernance.resolveHomeToolApproval({
					organizationId: agent.app.organizationId,
					userId: homeUserId,
					credential: agent.callerIdentity?.userId ? "user" : "tenant",
					appSlug: agent.appSlug ?? "",
					toolName,
					args: JSON.parse(JSON.stringify(options?.args ?? {})),
					approvalRequestId: homeApprovalId,
				});
			if (approval?.approved) {
				if (approval.initiatingAgentPrincipalId)
					options?.onHomeAgentVerified?.(approval.initiatingAgentPrincipalId);
				reportApprovalEvidence(options, {
					kind: "home_request",
					approverId: approval.evidence?.approverId ?? "unknown",
					approvedAt: approval.evidence?.approvedAt ?? new Date().toISOString(),
					...(approval.evidence
						? { presentedHash: approval.evidence.presentedHash }
						: {}),
					approvalRequestId: homeApprovalId,
					boundArgsHash: await approvalArgsHash(options?.args),
					// The receipt's slot for these exact arguments is used up.
					singleUse: true,
				});
				emitGovernanceAuditEvent(
					agent,
					tool,
					"destructive_approved",
					"home_tool_approval",
					{
						approvalRequestId: homeApprovalId,
						actor: homeUserId
							? `kernel on behalf of user:${homeUserId}`
							: "kernel",
						delegationMode: "kernel",
						subjectUserId: homeUserId,
					},
					homeUserId,
				);
				return null;
			}
		} catch {
			// Receipt lookup failures cannot fall back to another approval path.
		}
		return approvalFailure(
			"Home approval is unavailable or does not match this call. No side effect was executed.",
		);
	}
	// The platform's replay of an owner tool approval: only the matched,
	// consumed receipt lets it run; no policy or default may stand in.
	if (isOwnerApprovalReplayCall(agent, options)) {
		const candidate = options?.tenantPolicyCandidate;
		if (candidate?.descriptor.kind === "profile") {
			const verify = candidate.probe.revalidate;
			let consumed = false;
			candidate.probe.revalidate = async () => {
				if (consumed || !(await verify().catch(() => false))) return false;
				const result = await ownerToolApproval(agent, tool, options);
				if (result !== null) return false;
				consumed = true;
				return true;
			};
			return null;
		}
		// null means approved and consumed; undefined means no API client.
		const replay = await ownerToolApproval(agent, tool, options);
		return replay === undefined
			? approvalFailure(
					"Owner tool approval is unavailable. No side effect was executed.",
				)
			: replay;
	}
	if (options?.tenantPolicyCandidate?.effect.disposition === "deny")
		return approvalFailure(
			"The organization's tool policy denies this action.",
		);
	if (options?.nativePolicyCandidate?.effect.disposition === "deny")
		return approvalFailure(
			"The organization's tool policy denies this action.",
		);
	const trustedRecipients = await resolveTrustedRecipientSkip(
		agent,
		tool,
		annotations,
		options,
	);
	if (trustedRecipients) {
		const decision = await automaticApproval(
			"trusted recipient",
			"trusted_recipient",
			{
				trustedRecipientSend: {
					senderTediId: trustedRecipients.senderTediId,
					recipients: trustedRecipients.addresses,
				},
			},
		);
		if (decision) return decision;
		// The send API rechecks the stored list before executing.
		options!.args!.trustedRecipientsOnly = true;
		return null;
	}
	if (options?.nativePolicyCandidate?.effect.disposition === "ask") {
		const candidate = options.nativePolicyCandidate;
		const caller = agent.callerIdentity;
		const declared = ToolActionTypeSchema.safeParse(tool.actionType);
		if (
			isTedixOwnedChannelPublishBoundary(agent, tool) ||
			readApprovalPolicy(agent, tool) ||
			humanReservedActionClasses(
				`${agent.appSlug ?? ""}:${tool.toolId} ${tool.config?.endpoint ?? ""}`,
			).length > 0 ||
			(declared.success && isPlatformCriticalActionType(declared.data))
		)
			return approvalFailure(
				"This action requires a separate platform approval path.",
			);
		const latched = await automaticApproval();
		if (latched) return latched;
		if (
			caller?.authType !== "external_agent" ||
			!agent.env ||
			!caller.organizationId ||
			!caller.externalAgentPrincipalId ||
			!caller.externalAgentSessionId ||
			!caller.externalAgentClientRecordId ||
			!caller.externalAgentMcpServerId ||
			!caller.clientId
		)
			return approvalFailure("A verified machine session is required.");
		const identity = {
			organizationId: caller.organizationId,
			principalId: caller.externalAgentPrincipalId,
			sessionId: caller.externalAgentSessionId,
			clientRecordId: caller.externalAgentClientRecordId,
			clientId: caller.clientId,
			mcpServerId: caller.externalAgentMcpServerId,
		};
		const approvalRequestId =
			options.extra?._meta?.["com.tedix/approvalRequestId"];
		const verify = candidate.revalidate;
		const requestApproval = async (id?: string) => {
			if (!(await verify())) throw new Error("Policy changed");
			const authority = await resolveFreshExternalAgentAihAuthority(
				agent.env!,
				identity,
			);
			if (!authority) throw new Error("Machine authority changed");
			if (!(await verify())) throw new Error("Policy or tool scope changed");
			const client = getInternalApiClient(
				{ API_SERVICE: agent.env!.API_SERVICE },
				{
					organizationId: identity.organizationId,
					externalAgent: {
						principalId: identity.principalId,
						sessionId: identity.sessionId,
						clientRecordId: identity.clientRecordId,
					},
					scopes: authority.scopes,
				},
			);
			return client.mcpGovernance.requestNativeMachineToolApproval({
				organizationId: identity.organizationId,
				descriptor: candidate.descriptor,
				descriptorDigest: candidate.descriptorDigest,
				revisionId: candidate.revisionId,
				ruleDigest: candidate.ruleDigest,
				args: JSON.parse(JSON.stringify(options.args ?? {})),
				...(id ? { approvalRequestId: id } : {}),
			});
		};
		if (typeof approvalRequestId === "string") {
			let consumed = false;
			candidate.revalidate = async () => {
				if (consumed || !(await verify().catch(() => false))) return false;
				try {
					const result = await requestApproval(approvalRequestId);
					if (!result.approved) return false;
					consumed = true;
					reportApprovalEvidence(options, {
						kind: "machine_request",
						approverId: result.evidence?.approverId ?? "unknown",
						approvedAt: result.evidence?.approvedAt ?? new Date().toISOString(),
						...(result.evidence
							? { presentedHash: result.evidence.presentedHash }
							: {}),
						approvalRequestId,
						boundArgsHash: await approvalArgsHash(options.args),
						singleUse: true,
						policy: {
							revisionId: candidate.revisionId,
							ruleDigest: candidate.ruleDigest,
							descriptorDigest: candidate.descriptorDigest,
						},
					});
					return true;
				} catch {
					return false;
				}
			};
			return null;
		}
		try {
			const approval = await requestApproval();
			return {
				...approvalFailure(
					`Human approval required. Request ${approval.approvalRequestId} (${approval.status}): ${approval.url}. After approval, retry this exact call in the same session.`,
				),
				_meta: { "com.tedix/approval": approval },
			};
		} catch {
			return approvalFailure(
				"Machine approval is unavailable or access changed. No side effect was executed.",
			);
		}
	}
	if (
		options?.nativePolicyCandidate &&
		(options.nativePolicyCandidate.effect.riskTier !== "bounded_write" ||
			options.nativePolicyCandidate.effect.blastRadius !== "single_resource")
	)
		return approvalFailure(
			"This native action requires separate human approval.",
		);
	if (options?.tenantPolicyCandidate?.effect.disposition === "ask") {
		const candidate = options.tenantPolicyCandidate;
		const caller = agent.callerIdentity;
		if (
			candidate.descriptor.kind === "machine" &&
			caller?.authType === "external_agent"
		) {
			const declared = ToolActionTypeSchema.safeParse(tool.actionType);
			const toolRisk = resolveToolRiskPolicy({
				meta: tool.meta ?? null,
			})?.riskTier;
			const requiresAdmin =
				candidate.effect.riskTier !== "bounded_write" ||
				candidate.effect.blastRadius !== "single_resource" ||
				toolRisk === "high_impact_write" ||
				toolRisk === "external_side_effect";
			if (
				isTedixOwnedChannelPublishBoundary(agent, tool) ||
				readApprovalPolicy(agent, tool) ||
				humanReservedActionClasses(
					`${agent.appSlug ?? ""}:${tool.toolId} ${tool.config?.endpoint ?? ""} ${tool.config?.mcpToolName ?? ""}`,
				).length > 0 ||
				(declared.success && isPlatformCriticalActionType(declared.data))
			)
				return approvalFailure(
					"This action requires a separate platform approval path.",
				);
			const latched = await automaticApproval();
			if (latched) return latched;
			try {
				if (
					!agent.env ||
					!caller.organizationId ||
					!caller.externalAgentPrincipalId ||
					!caller.externalAgentSessionId ||
					!caller.externalAgentClientRecordId ||
					!caller.externalAgentMcpServerId ||
					!caller.clientId ||
					!agent.appId
				)
					throw new Error("Missing verified machine context");
				const identity = {
					organizationId: caller.organizationId,
					principalId: caller.externalAgentPrincipalId,
					sessionId: caller.externalAgentSessionId,
					clientRecordId: caller.externalAgentClientRecordId,
					clientId: caller.clientId,
					mcpServerId: caller.externalAgentMcpServerId,
				};
				await prepareMachineProviderProof(
					{
						...agent,
						appId: candidate.descriptor.mount.rootAppId,
					} as ServerContext,
					{
						profileId: candidate.descriptor.profileId,
						exampleArgs: options.args ?? {},
					},
					candidate.descriptor.accountRevisionDigest,
				);
				if (!(await candidate.probe.revalidate()))
					throw new Error("Policy changed");
				const authority = await resolveFreshExternalAgentAihAuthority(
					agent.env,
					identity,
				);
				if (
					!authority ||
					!hasScope(authority.scopes, "connections.execute") ||
					(requiresAdmin && !hasScope(authority.scopes, "connections.admin"))
				)
					throw new Error("Machine authority changed");
				const client = getInternalApiClient(
					{ API_SERVICE: agent.env.API_SERVICE },
					{
						organizationId: identity.organizationId,
						externalAgent: {
							principalId: identity.principalId,
							sessionId: identity.sessionId,
							clientRecordId: identity.clientRecordId,
						},
						scopes: authority.scopes,
					},
				);
				const approvalRequestId =
					options.extra?._meta?.["com.tedix/approvalRequestId"];
				if (typeof approvalRequestId === "string") {
					const verify = candidate.probe.revalidate;
					const descriptor = candidate.descriptor;
					let consumed = false;
					candidate.probe.revalidate = async () => {
						if (consumed || !(await verify().catch(() => false))) return false;
						try {
							const freshAuthority =
								await resolveFreshExternalAgentAihAuthority(
									agent.env!,
									identity,
								);
							if (
								!freshAuthority ||
								!hasScope(freshAuthority.scopes, "connections.execute") ||
								(requiresAdmin &&
									!hasScope(freshAuthority.scopes, "connections.admin")) ||
								!(await verify())
							)
								return false;
							const freshClient = getInternalApiClient(
								{ API_SERVICE: agent.env!.API_SERVICE },
								{
									organizationId: identity.organizationId,
									externalAgent: {
										principalId: identity.principalId,
										sessionId: identity.sessionId,
										clientRecordId: identity.clientRecordId,
									},
									scopes: freshAuthority.scopes,
								},
							);
							const result =
								await freshClient.mcpGovernance.requestMachineToolApproval({
									organizationId: identity.organizationId,
									descriptor,
									descriptorDigest: candidate.descriptorDigest,
									revisionId: candidate.revisionId,
									ruleDigest: candidate.ruleDigest,
									args: JSON.parse(JSON.stringify(options.args ?? {})),
									approvalRequestId,
								});
							if (!result.approved) return false;
							consumed = true;
							reportApprovalEvidence(options, {
								kind: "machine_request",
								approverId: result.evidence?.approverId ?? "unknown",
								approvedAt:
									result.evidence?.approvedAt ?? new Date().toISOString(),
								...(result.evidence
									? { presentedHash: result.evidence.presentedHash }
									: {}),
								approvalRequestId,
								boundArgsHash: await approvalArgsHash(options.args),
								singleUse: true,
								policy: {
									revisionId: candidate.revisionId,
									ruleDigest: candidate.ruleDigest,
									descriptorDigest: candidate.descriptorDigest,
								},
							});
							return true;
						} catch {
							return false;
						}
					};
					return null;
				}
				const approval = await client.mcpGovernance.requestMachineToolApproval({
					organizationId: identity.organizationId,
					descriptor: candidate.descriptor,
					descriptorDigest: candidate.descriptorDigest,
					revisionId: candidate.revisionId,
					ruleDigest: candidate.ruleDigest,
					args: JSON.parse(JSON.stringify(options.args ?? {})),
				});
				if (approval.approved) return null;
				return {
					...approvalFailure(
						`Human approval required. Request ${approval.approvalRequestId} (${approval.status}): ${approval.url}. After approval, retry this exact call in the same session.`,
					),
					_meta: { "com.tedix/approval": approval },
				};
			} catch {
				return approvalFailure(
					"Machine approval is unavailable or access changed. No side effect was executed.",
				);
			}
		}
		const decision = await ownerToolApproval(agent, tool, options);
		return decision === undefined
			? approvalFailure("Owner approval is required for this action.")
			: decision;
	}
	const isOwnedChannelBoundary = isTedixOwnedChannelPublishBoundary(
		agent,
		tool,
	);
	const policy = resolveToolRiskPolicy({ meta: tool.meta ?? null });
	// Persisted operator tools can predate policy metadata. Bind this built-in
	// classification to the RPC route and verified identity, never request metadata.
	const toolName = tool.toolId.split("__").at(-1);
	const sessionLifecycleTool =
		tool.config?.transport === "rpc" &&
		((toolName === "end_external_agent_session" &&
			tool.config.endpoint === "externalAgentIdentity/endSession") ||
			(toolName === "revoke_external_agent_mcp_credential" &&
				tool.config.endpoint === "externalAgentIdentity/revokeMcpCredential"))
			? toolName
			: undefined;
	// The API accepts these only from the gateway-verified session and client,
	// so an owner-approved replay of an own-session call can never succeed.
	// A credential revoke must also name the bearer this call arrived with.
	const ownSessionLifecycle =
		!!sessionLifecycleTool &&
		builtinToolPolicyMetadata(sessionLifecycleTool)?.ownSessionRisk === "low" &&
		agent.callerIdentity?.authType === "external_agent" &&
		!!agent.callerIdentity.externalAgentPrincipalId &&
		!!agent.callerIdentity.externalAgentSessionId &&
		!!agent.callerIdentity.externalAgentClientRecordId &&
		!!agent.app?.organizationId &&
		agent.callerIdentity.organizationId === agent.app.organizationId &&
		options?.args?.organizationId === agent.app.organizationId &&
		options.args.principalId ===
			agent.callerIdentity.externalAgentPrincipalId &&
		options.args.sessionId === agent.callerIdentity.externalAgentSessionId &&
		(sessionLifecycleTool !== "revoke_external_agent_mcp_credential" ||
			options.args.clientRecordId ===
				agent.callerIdentity.externalAgentClientRecordId);
	// A runner's own Attempt credential: the API issues it only to the session
	// holding the live Attempt whose recorded route names that key or gateway,
	// and the Attempt check below must match this session. An owner-approved
	// replay runs as the owner, whom the API refuses, so a card could never run.
	const attemptProviderCredential =
		tool.config?.transport === "rpc" &&
		toolName === "issue_work_attempt_provider_credential" &&
		tool.config.endpoint === "workItems/issueAttemptProviderCredential" &&
		agent.callerIdentity?.authType === "external_agent" &&
		!!agent.callerIdentity.externalAgentPrincipalId &&
		!!agent.callerIdentity.externalAgentSessionId &&
		!agent.callerIdentity.ownerHostSessionId &&
		!agent.callerIdentity.kernel &&
		!!agent.app?.organizationId &&
		agent.callerIdentity.organizationId === agent.app.organizationId;
	// An owner/admin purpose repair is bounded; any other update stays unclassified.
	const purposeRepairPolicy =
		policy?.argumentPolicy === "work_item_purpose_repair";
	const boundedPurposeRepair =
		purposeRepairPolicy &&
		policy.riskTier === "bounded_write" &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "workItems/updateSpecification" &&
		isWorkItemPurposeRepairCall(options?.args);
	const reviewedEffect =
		tool.config?.transport === "mcp"
			? reviewedConnectedEffect({
					providerId: connectedProviderId(tool),
					toolName:
						typeof tool.config.mcpToolName === "string"
							? tool.config.mcpToolName
							: undefined,
					args: options?.args,
				})
			: undefined;
	// The API checks active owner/admin membership, draft state and revision.
	const certificationStart =
		callerIsUserPrincipalPath(agent) &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "skills/runWorkflow" &&
		options?.args?.certification === true;
	const risk =
		reviewedEffect ??
		(certificationStart ? "bounded_write" : undefined) ??
		(ownSessionLifecycle
			? "bounded_write"
			: sessionLifecycleTool || (policy?.argumentPolicy && !purposeRepairPolicy)
				? "high_impact_write"
				: purposeRepairPolicy
					? boundedPurposeRepair
						? "bounded_write"
						: undefined
					: policy?.riskTier);
	if (ownSessionLifecycle || reviewedEffect || certificationStart)
		annotations = {
			...annotations,
			readOnlyHint: reviewedEffect === "read",
			destructiveHint: false,
		};
	const configuredApproval = readApprovalPolicy(agent, tool);
	const workflowCaller = agent.callerIdentity;
	// A Tedix API tool whose stored row declares it a read ("list secrets",
	// "get provider key spend") names a reserved subject without acting on it.
	// The declaration is an owner's D1 statement, never derived from the name.
	const declaredClass = declaredToolClass(tool);
	const declaredRead =
		tool.config?.transport === "rpc" &&
		declaredClass?.writeCapability === "read" &&
		declaredClass.riskTier === "read" &&
		risk === "read" &&
		annotations?.readOnlyHint === true;
	// So only a person may declare a tool a read; standing autonomy covers
	// ordinary tool edits, not this statement.
	const agentDeclaresRead =
		callerIsAgent(agent, options?.extra) &&
		tool.config?.transport === "rpc" &&
		(tool.config.endpoint === "appTools/create" ||
			tool.config.endpoint === "appTools/update") &&
		options?.args?.writeCapability === "read";
	const humanBoundary =
		isExternalAgentEnrollment(tool.config) ||
		agentDeclaresRead ||
		annotations?.destructiveHint === true ||
		(!reviewedEffect &&
			!certificationStart &&
			// Giving up the caller's own bearer reduces access; it is not the
			// credential handling the reserved class protects.
			!ownSessionLifecycle &&
			!attemptProviderCredential &&
			!declaredRead &&
			humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
				.length > 0) ||
		risk === "high_impact_write" ||
		risk === "external_side_effect";
	// Only a verified run and its pinned, active revision can approve a declared
	// capability. Service headers alone are correlation, not authorization.
	const manifestProtectedEffect =
		humanReservedActionClasses(
			`${tool.config?.endpoint ?? ""} ${tool.config?.mcpToolName ?? ""}`,
		).length > 0;
	const declaredActionType = ToolActionTypeSchema.safeParse(tool.actionType);
	const tenantPolicy = options?.tenantPolicyCandidate;
	const nativePolicy = options?.nativePolicyCandidate;
	if (
		nativePolicy?.effect.disposition === "allow" &&
		nativePolicy.effect.riskTier === "bounded_write" &&
		nativePolicy.effect.blastRadius === "single_resource" &&
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		!manifestProtectedEffect &&
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
			.length === 0 &&
		!(
			declaredActionType.success &&
			isPlatformCriticalActionType(declaredActionType.data)
		)
	) {
		if (!(await nativePolicy.revalidate().catch(() => false)))
			return approvalFailure("The native tool policy changed.");
		return automaticApproval(
			`native policy ${nativePolicy.revisionId}`,
			"native_policy",
		);
	}
	if (
		tenantPolicy?.effect.disposition === "allow" &&
		tenantPolicy.effect.riskTier === "bounded_write" &&
		tenantPolicy.effect.blastRadius === "single_resource" &&
		policy?.riskTier !== "high_impact_write" &&
		policy?.riskTier !== "external_side_effect" &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		!manifestProtectedEffect &&
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
			.length === 0 &&
		!(
			declaredActionType.success &&
			isPlatformCriticalActionType(declaredActionType.data)
		)
	) {
		return automaticApproval(
			`tenant policy ${tenantPolicy.revisionId}`,
			"tenant_policy",
		);
	}
	// A declared action type an organization admin opted in. An undeclared,
	// destructive or platform-critical tool, an explicit tool policy and the
	// owned publish boundary never take this path; external effects such as a
	// comment on a provider's issue may, because that is what the admin chose.
	if (
		declaredActionType.success &&
		risk !== "read" &&
		annotations?.readOnlyHint !== true &&
		!isPlatformCriticalActionType(declaredActionType.data) &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		!manifestProtectedEffect &&
		annotations?.destructiveHint !== true &&
		tool.writeCapability !== "destructive" &&
		risk !== "high_impact_write" &&
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
			.length === 0
	) {
		const latched = await automaticApproval();
		if (latched) return latched;
		const optIn = await resolveActionTypeOptIn(
			agent,
			tool,
			declaredActionType.data,
		);
		if (optIn)
			return automaticApproval(
				`Allowed without asking by the organization setting for "${declaredActionType.data.replaceAll("_", " ")}"`,
				`action_type:${declaredActionType.data}`,
				{
					resolvedBy: "action_type_opt_in",
					actionType: declaredActionType.data,
					grantId: optIn.grantId,
				},
			);
	}
	// A tenant skill reaches platform tools (os.*, tedix.*) on the public tedix
	// app, which another organization owns. The run, skill, tedi and policy
	// belong to the caller's organization, so authorize there; the API checks
	// that the run and declared namespace exist in that organization.
	const manifestOrganizationId =
		workflowCaller?.organizationId &&
		(workflowCaller.organizationId === agent.app?.organizationId ||
			agent.app?.visibility === "public")
			? workflowCaller.organizationId
			: undefined;
	if (
		!humanBoundary &&
		!manifestProtectedEffect &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		workflowCaller?.authType === "service" &&
		!workflowCaller.kernel &&
		workflowCaller.skillRunId &&
		workflowCaller.skillId &&
		workflowCaller.tediId &&
		manifestOrganizationId &&
		workflowCaller.workflowExecutionEpoch !== undefined &&
		agent.app?.organizationId &&
		agent.apiClient?.mcpGovernance?.resolveSkillManifestAuthorization
	) {
		let stage = "transport_policy";
		try {
			const resolveTransport =
				agent.apiClient.mcpGovernance.resolveAgentTransportPolicy;
			const transportPolicy = resolveTransport
				? await retryOnceOnTransientFailure(() =>
						resolveTransport({
							organizationId: manifestOrganizationId,
							tediId: workflowCaller.tediId,
						}),
					)
				: undefined;
			const askForClasses = transportPolicy?.autonomy?.askForClasses;
			if (
				askForClasses?.includes("*") ||
				askForClasses?.includes(`tool:${agent.appSlug ?? ""}:${tool.toolId}`) ||
				(transportPolicy?.requireExplicitApprovalPolicy &&
					thirdPartyTransport(tool))
			)
				return approvalFailure(
					`Action "${tool.toolId}" requires approval under its configured policy. No side effect was executed.`,
				);
			stage = "manifest_authorization";
			const gatewayNamespace =
				typeof tool.config?._aggregateNamespace === "string"
					? tool.config._aggregateNamespace
					: tool.toolId.split("__").slice(0, -1).join("__") || agent.appSlug;
			const gatewayMethod = tool.toolId.split("__").at(-1)!;
			// A skill declares and calls the Code Mode name. Platform RPC tools
			// sit under their endpoint's namespace (`rationaleRecords/create` is
			// `rationale.create_rationale_records`, gateway `tedix__…`); a nested
			// wrapper mounts under its slug (`notion-tedix__notion-fetch` is
			// `notion_tedix.notion_fetch`). Either pair names this tool.
			const codeModeNamespace = resolveMcpToolNamespace(
				tool,
				agent.appMetadata?.mcpConfig?.codeModeNamespaces as
					| Record<string, string>
					| undefined,
			);
			const codeModeMethod = sanitizeToolName(
				tool.toolId.includes("__")
					? tool.toolId.split("__").slice(1).join("__")
					: tool.toolId,
			);
			const governance = agent.apiClient.mcpGovernance;
			const manifestInput = {
				organizationId: manifestOrganizationId,
				runId: workflowCaller.skillRunId,
				skillId: workflowCaller.skillId,
				tediId: workflowCaller.tediId,
				executionEpoch: workflowCaller.workflowExecutionEpoch,
			};
			const resolveManifest = (namespace: string | undefined, method: string) =>
				retryOnceOnTransientFailure(() =>
					governance.resolveSkillManifestAuthorization!({
						...manifestInput,
						method,
						namespace,
						sourceAppSlug:
							typeof tool.config?._sourceAppSlug === "string"
								? tool.config._sourceAppSlug
								: agent.appSlug,
						targetTediId:
							typeof tool.config?._aggregateTediId === "string"
								? tool.config._aggregateTediId
								: undefined,
					}),
				);
			let resolution = await resolveManifest(gatewayNamespace, gatewayMethod);
			if (
				!resolution.approved &&
				(codeModeNamespace !== gatewayNamespace ||
					codeModeMethod !== gatewayMethod)
			)
				resolution = await resolveManifest(codeModeNamespace, codeModeMethod);
			if (resolution.approved && resolution.skillId && resolution.revision) {
				stage = "manifest_audit";
				emitGovernanceAuditEvent(
					agent,
					tool,
					"destructive_approved",
					`approved by manifest of skill ${resolution.skillId} rev ${resolution.revision}`,
					{
						resolvedBy: "skill_manifest",
						skillId: resolution.skillId,
						skillRevision: resolution.revision,
						skillRunId: workflowCaller.skillRunId,
					},
				);
				reportApprovalEvidence(options, {
					kind: "skill_manifest",
					approverId: `skill:${resolution.skillId}@${resolution.revision}`,
					approvedAt: new Date().toISOString(),
					singleUse: false,
					policy: {
						ruleId: `skill:${resolution.skillId}@${resolution.revision}`,
					},
				});
				return null;
			}
			return approvalFailure(
				resolution.denialReason === "skill_draft"
					? "Skill is draft; a signed-in organization owner or admin must certify and activate it before unattended runs, including read-only workflows. Draft tool calls require a user-started certification run on the current revision; no tool call was executed."
					: "Skill run identity or declared manifest capability is invalid; no side effect was executed.",
			);
		} catch (error) {
			// Upstream errors can include arguments or credentials; log correlation
			// and the failure class, never the message, cause or stack.
			console.warn("[governance] skill_manifest_authorization_unavailable", {
				stage,
				errorClass:
					error instanceof Error ? error.constructor.name : typeof error,
				organizationId: manifestOrganizationId,
				skillRunId: workflowCaller.skillRunId,
				skillId: workflowCaller.skillId,
				executionEpoch: workflowCaller.workflowExecutionEpoch,
				toolId: tool.toolId,
			});
			return approvalFailure(
				"Skill manifest authorization is unavailable; no side effect was executed.",
			);
		}
	}
	// An owner starting an active skill of this organization is the human
	// decision. The API checks membership, lifecycle and the workflow; every
	// effect inside the run keeps its own manifest and approval gates.
	if (
		!configuredApproval &&
		!isOwnedChannelBoundary &&
		!certificationStart &&
		callerIsUserPrincipalPath(agent) &&
		agent.callerIdentity?.userId &&
		!agent.callerIdentity.kernel &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "skills/runWorkflow" &&
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
			.length === 0 &&
		agent.app?.organizationId &&
		agent.apiClient?.mcpGovernance?.resolveOwnerSkillStart
	) {
		const skillId =
			typeof options?.args?.skillId === "string"
				? options.args.skillId
				: undefined;
		const slug =
			typeof options?.args?.slug === "string" ? options.args.slug : undefined;
		if (skillId || slug) {
			try {
				const start =
					await agent.apiClient.mcpGovernance.resolveOwnerSkillStart({
						organizationId: agent.app.organizationId,
						userId: agent.callerIdentity.userId,
						...(skillId ? { skillId } : {}),
						...(slug ? { slug } : {}),
					});
				if (start.approved) {
					emitGovernanceAuditEvent(
						agent,
						tool,
						"destructive_approved",
						"owner_skill_start",
						{
							resolvedBy: "owner_skill_start",
							skillId: start.skillId,
							skillRevision: start.revision,
						},
					);
					reportApprovalEvidence(options, {
						kind: "owner_skill_start",
						approverId: agent.callerIdentity.userId,
						approvedAt: new Date().toISOString(),
						singleUse: false,
					});
					return null;
				}
			} catch (error) {
				console.warn("[governance] owner_skill_start_unavailable", {
					errorClass:
						error instanceof Error ? error.constructor.name : typeof error,
					organizationId: agent.app.organizationId,
					toolId: tool.toolId,
				});
			}
		}
	}
	// Stopping one's own reply withdraws the user's request. Verify ownership
	// from the API receipt, never caller arguments or request metadata.
	if (
		!configuredApproval &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "kernelRuntime/cancelRun" &&
		tool.toolId.split("__").at(-1) === "cancel_home_run" &&
		callerIsUserPrincipalPath(agent) &&
		agent.callerIdentity?.userId &&
		!agent.callerIdentity.tediId &&
		!agent.callerIdentity.externalAgentPrincipalId &&
		!agent.callerIdentity.kernel &&
		!agent.callerIdentity.ownerHostSessionId &&
		agent.app?.organizationId &&
		(!options?.args?.organizationId ||
			options.args.organizationId === agent.app.organizationId) &&
		typeof options?.args?.runId === "string"
	) {
		try {
			const receipt = await agent.apiClient?.kernelRuntime.readRun({
				organizationId: agent.app.organizationId,
				runId: options.args.runId,
			});
			const saved = receipt?.run.metadata?.redriveInput;
			if (
				receipt?.run.id === options.args.runId &&
				receipt.run.organizationId === agent.app.organizationId &&
				isRecord(saved) &&
				saved.descopeUserId === agent.callerIdentity.userId
			) {
				emitGovernanceAuditEvent(
					agent,
					tool,
					"destructive_approved",
					"own_home_run",
				);
				reportApprovalEvidence(options, {
					kind: "own_home_run",
					approverId: agent.callerIdentity.userId,
					approvedAt: new Date().toISOString(),
					singleUse: false,
				});
				return null;
			}
		} catch {
			// Unavailable or inaccessible ownership proof retains the approval gate.
		}
	}
	// This call IS the human's approval. The API still checks the run, tenant,
	// conversation access and owner/admin authority; asking again creates a loop.
	// These two control routes have a conservative built-in high-impact class.
	// That class must not turn recording intent or answering into a second ask.
	// Wire annotations mark that class destructive too, so a Home tool counts
	// as destructive only when its own definition says so.
	const homeSurfaceTool = isGeneratedHomeTool(tool);
	const controlBoundary =
		(homeSurfaceTool
			? tool.annotations?.destructiveHint === true
			: annotations?.destructiveHint === true) ||
		(risk === "high_impact_write" && !homeSurfaceTool) ||
		risk === "external_side_effect" ||
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`).length >
			0;
	if (
		!controlBoundary &&
		!configuredApproval &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "kernelRuntime/respondApproval" &&
		tool.toolId.split("__").at(-1) === "respond_home_approval" &&
		callerIsUserPrincipalPath(agent) &&
		agent.callerIdentity?.userId &&
		!agent.callerIdentity.tediId &&
		!agent.callerIdentity.externalAgentPrincipalId &&
		!agent.callerIdentity.kernel &&
		!agent.callerIdentity.ownerHostSessionId
	)
		return null;
	// Enqueue records intent; the kernel authorizes and risk-checks execution.
	// Tasks capability alone must not turn that ingress into a destructive action.
	if (
		!controlBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "kernelRuntime/enqueueMessage"
	)
		return null;
	// The API checks the owner's saved fixture or test workspace grant on
	// every call. Chat cleanup is confined to this session's disposable chat.
	if (
		!configuredApproval &&
		isGeneratedHomeTool(tool) &&
		tool.config?.transport === "rpc" &&
		workflowCaller?.authType === "external_agent" &&
		workflowCaller.externalAgentSessionId &&
		workflowCaller.organizationId === agent.app?.organizationId &&
		[
			AGENT_BROWSER_CHAT_TOOLS.send,
			AGENT_BROWSER_CHAT_TOOLS.delete,
			SAVED_GATEWAY_VERIFICATION_TOOL,
		].some(
			({ name, endpoint }) =>
				tool.toolId === `home__${name}` && tool.config?.endpoint === endpoint,
		)
	)
		return null;
	if (
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		(!callerIsAgent(agent, options?.extra) ||
			risk === "read" ||
			(!risk && annotations?.readOnlyHint === true))
	)
		return null;
	const lifecycleEndpoint = AgentLifecycleEndpointSchema.safeParse(
		tool.config?.endpoint,
	);
	// Check admission before org autonomy so an admitted session can keep its lease
	// and record its result even when the organization has no standing consent.
	if (
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		risk === "bounded_write" &&
		lifecycleEndpoint.success &&
		tool.config?.transport === "rpc" &&
		agent.callerIdentity?.authType === "external_agent" &&
		agent.callerIdentity.externalAgentPrincipalId &&
		agent.callerIdentity.externalAgentSessionId &&
		agent.app?.organizationId &&
		options?.args &&
		agent.apiClient?.mcpGovernance?.resolveAgentLifecycleAuthorization
	) {
		try {
			const resolution =
				await agent.apiClient.mcpGovernance.resolveAgentLifecycleAuthorization({
					organizationId: agent.app.organizationId,
					principalId: agent.callerIdentity.externalAgentPrincipalId,
					sessionId: agent.callerIdentity.externalAgentSessionId,
					endpoint: lifecycleEndpoint.data,
					args: options.args,
				});
			if (resolution.approved) {
				emitGovernanceAuditEvent(
					agent,
					tool,
					"destructive_approved",
					"admitted_lifecycle_write",
					{ resolvedBy: "attempt" },
				);
				reportApprovalEvidence(options, {
					kind: "attempt_lifecycle",
					approverId: agent.callerIdentity.externalAgentPrincipalId,
					approvedAt: new Date().toISOString(),
					singleUse: false,
				});
				return null;
			}
		} catch {
			return preDispatchUnavailableToolResult(
				"attempt_authorization_unavailable",
				"Attempt authorization is unavailable; no side effect was executed.",
				5,
			);
		}
	}
	if (attemptProviderCredential)
		return approvalFailure(
			"Only the session holding this live Attempt can get its provider credential. No side effect was executed.",
		);
	// Platform default (organization-autonomy.v1.json): Tedix's own
	// in-organization operations (Work items, workspace and app management,
	// skill and schedule operations, run starts) need no card unless the
	// organization opted out. The tool and its API route decide, never request
	// text. Critical actions, external effects, configured approval policies,
	// manifest-protected effects and the owned publish boundary keep their gates;
	// a skill run's own calls were decided by its manifest above, and a person
	// starting a skill by the owner check above, and an agent's own Work
	// lifecycle writes by the Attempt check above.
	// Only the organization's own people and tedis inherit the default. External
	// agents, owner-host coding sessions, service and anonymous callers keep
	// their gates unless the organization grants explicit autonomy; the
	// exceptions are a runner's own Clef tool choice and Attempt start below.
	const identity = agent.callerIdentity;
	const inOrganizationCaller =
		!!identity &&
		!identity.externalAgentPrincipalId &&
		!identity.ownerHostSessionId &&
		!identity.kernel &&
		((identity.authType === "tedi" && !!identity.tediId) ||
			(callerIsUserPrincipalPath(agent) && !!identity.userId));
	// The internal RPC authorizes the sender against this Work and its attempt.
	const workFollowup =
		tool.config?.transport === "rpc" &&
		isInternalWorkAttemptMessage(tool.toolId, tool.config.endpoint as string) &&
		risk === "bounded_write" &&
		annotations?.destructiveHint !== true &&
		options?.args?.interrupt !== true;
	const ownerHostFollowup =
		workFollowup &&
		callerIsUserPrincipalPath(agent) &&
		!!identity?.userId &&
		!!identity.ownerHostSessionId &&
		!identity.kernel &&
		!identity.externalAgentPrincipalId;
	const runnerSession =
		identity?.authType === "external_agent" &&
		!!identity.externalAgentPrincipalId &&
		!!identity.externalAgentSessionId &&
		!identity.ownerHostSessionId &&
		!identity.kernel;
	// The API checks the active runner, assigned harness and Work admission rules.
	const runnerAttemptStart =
		runnerSession &&
		!!agent.app?.organizationId &&
		identity.organizationId === agent.app.organizationId &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "workItems/startAttempt" &&
		risk === "bounded_write" &&
		annotations?.destructiveHint !== true;
	// A runner asks Clef which tool runs its Work before it can start an
	// Attempt. The API records only that routing decision in the caller's org.
	const runnerToolChoice =
		runnerSession &&
		!!agent.app?.organizationId &&
		identity.organizationId === agent.app.organizationId &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "agentTurnTriage/chooseTool" &&
		risk === "bounded_write" &&
		annotations?.destructiveHint !== true;
	const platformOperationCandidate =
		(inOrganizationCaller ||
			ownerHostFollowup ||
			runnerAttemptStart ||
			runnerToolChoice) &&
		!isOwnedChannelBoundary &&
		// A person's ordinary skill start is the owner check's decision above;
		// a certification run is not (the API checks owner/admin, draft and
		// revision), so it takes the default like any other run start.
		!(
			callerIsUserPrincipalPath(agent) &&
			tool.config?.endpoint === "skills/runWorkflow" &&
			!certificationStart
		) &&
		!configuredApproval &&
		tool.config?.transport === "rpc" &&
		risk !== "external_side_effect" &&
		(workFollowup ||
			(!manifestProtectedEffect &&
				humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
					.length === 0));
	const platformEndpoint =
		typeof tool.config?.endpoint === "string" ? tool.config.endpoint : null;
	const resolveTransportPolicy =
		agent.apiClient?.mcpGovernance?.resolveAgentTransportPolicy;
	if (
		platformOperationCandidate &&
		agent.app?.organizationId &&
		resolveTransportPolicy
	) {
		try {
			const policy = await resolveTransportPolicy({
				organizationId: agent.app.organizationId,
				...(agent.callerIdentity?.tediId
					? { tediId: agent.callerIdentity.tediId }
					: {}),
			});
			const decision = decideAutoApproval({
				kind: "platform",
				toolName: tool.toolId,
				endpoint: platformEndpoint,
				policy,
				classId: `tool:${agent.appSlug ?? ""}:${tool.toolId}`,
			});
			if (decision.autoApprove)
				return automaticApproval(decision.reason, decision.ruleId!, undefined, {
					inWorkHistory: decision.ruleId === "work_items",
				});
		} catch {
			// Without the policy the normal gates below decide; nothing has run.
		}
	}
	let autonomy: DelegationAutonomyPolicy | undefined;
	if (
		callerIsAgent(agent, options?.extra) &&
		agent.apiClient?.mcpGovernance?.resolveAgentTransportPolicy &&
		agent.app?.organizationId
	) {
		try {
			const policy =
				await agent.apiClient.mcpGovernance.resolveAgentTransportPolicy({
					organizationId: agent.app.organizationId,
					...(agent.callerIdentity?.tediId
						? { tediId: agent.callerIdentity.tediId }
						: {}),
				});
			autonomy = policy.autonomy;
		} catch {
			// Typed so a client can resend the call: nothing has run yet.
			return preDispatchUnavailableToolResult(
				"autonomous_policy_unavailable",
				"Autonomous action policy is unavailable; no side effect was executed.",
				5,
			);
		}
	}
	const autonomousDecision = decideAutonomousAction({
		policy: autonomy,
		classId: `tool:${agent.appSlug ?? ""}:${tool.toolId}`,
		risk:
			ownSessionLifecycle || risk === "read"
				? "low"
				: risk === "bounded_write"
					? "medium"
					: risk
						? "high"
						: "unknown",
		content:
			reviewedEffect || certificationStart
				? "reviewed tool effect"
				: ownSessionLifecycle
					? "verified own-session lifecycle"
					: `${agent.appSlug ?? ""}:${tool.toolId}`,
	});
	const wouldAutoApprove =
		(autonomy && autonomousDecision.autoApprove) ||
		configuredApproval === "always" ||
		configuredApproval === "once";
	if (wouldAutoApprove) {
		const latched = await automaticApproval();
		if (latched) return latched;
	}
	// Org standing consent covers bounded actions; Work authorization is separate.
	if (
		autonomy &&
		autonomousDecision.autoApprove &&
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		annotations?.destructiveHint !== true &&
		configuredApproval !== "always" &&
		configuredApproval !== "once" &&
		configuredApproval !== "work_item"
	) {
		return automaticApproval(autonomousDecision.reason, "delegation_autonomy", {
			policyVersion: autonomy.version,
			policyPack: autonomy.policyPack,
		});
	}
	if (
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		!autonomy &&
		!callerIsAgent(agent, options?.extra)
	)
		return null;
	// Arguments cannot certify a preview: downstream schemas may discard dryRun.

	// Grant lookup precedes stateless confirmation and input_required.
	// and works identically in the Code Mode inner-sandbox path (no
	// input_required emission involved — it's a single awaited network call,
	// not a client round trip). Only engages when the tool's D1 config declares
	// `approvalPolicy: "once" | "always"`; every other tool (the overwhelming
	// majority, field absent) skips this block entirely and falls through to
	// exactly today's behavior below.
	const grantApproval = await tryResolveApprovalGrant(agent, tool);
	if (grantApproval) {
		if (!grantApproval.approved) {
			const ownerApproval = await ownerToolApproval(agent, tool, options);
			if (ownerApproval !== undefined) return ownerApproval;
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				"grant_not_approved",
			);
			return approvalFailure(
				`Action "${tool.toolId}" was not approved: the configured approval policy requires a current durable grant. No side effect was executed.`,
			);
		}
		const organizationBlocked = await organizationApproval();
		if (organizationBlocked) return organizationBlocked;
		emitGovernanceAuditEvent(
			agent,
			tool,
			"grant_approved",
			`durable grant ${grantApproval.grantId}`,
			{ grantId: grantApproval.grantId },
		);
		console.log(
			`[governance] ${tool.toolId} approved via durable grant ${grantApproval.grantId}`,
		);
		// Grants bind caller, app and tool, never arguments; the API does not
		// return who made the grant, so the grant itself is the authority.
		reportApprovalEvidence(options, {
			kind: "durable_grant",
			approverId: `grant:${grantApproval.grantId}`,
			approvedAt: new Date().toISOString(),
			singleUse: grantApproval.grantKind === "once",
			policy: { ruleId: grantApproval.grantId },
		});
		return null;
	}

	const approvalPolicy = readApprovalPolicy(agent, tool);
	const requiresWorkItemAuthorization =
		approvalPolicy === "work_item" &&
		(isOwnedChannelBoundary
			? !callerIsUserPrincipalPath(agent)
			: callerIsAgent(agent, options?.extra));
	if (requiresWorkItemAuthorization) {
		const resolution = await resolveWorkItemAuthorization(
			agent,
			tool,
			options?.args ?? {},
		);
		if (resolution.approved) {
			emitGovernanceAuditEvent(
				agent,
				tool,
				"work_item_approved",
				resolution.reason,
				{
					workItemId: resolution.workItemId,
					authorizationScopeWorkItemId: resolution.authorizationScopeWorkItemId,
					authorizationCommentId: resolution.authorizationCommentId,
					attemptId: resolution.attemptId,
					campaignKey: resolution.campaignKey,
					validUntil: resolution.validUntil,
				},
			);
			console.log(
				`[governance] ${tool.toolId} approved by Work Item ${resolution.workItemId}`,
			);
			// Not traced past the API: the receipt's scope is matched there, and
			// its author is not returned, so the receipt comment is the authority.
			reportApprovalEvidence(options, {
				kind: "work_item_authorization",
				approverId: resolution.authorizationCommentId
					? `work_item_comment:${resolution.authorizationCommentId}`
					: `work_item:${resolution.workItemId ?? "unknown"}`,
				approvedAt: new Date().toISOString(),
				singleUse: false,
				...(resolution.authorizationCommentId
					? { policy: { ruleId: resolution.authorizationCommentId } }
					: {}),
			});
			return null;
		}

		emitGovernanceAuditEvent(
			agent,
			tool,
			"destructive_denied",
			`work_item_authorization:${resolution.reason}`,
			{ workItemId: resolution.workItemId },
		);
		return approvalFailure(
			`Action "${tool.toolId}" was not approved: no current server-attributed authorization receipt from an accountable principal matches the active Work Item and publish scope (${resolution.reason}). No side effect was executed.`,
		);
	}

	if (autonomy || humanBoundary || isOwnedChannelBoundary) {
		const ownerApproval = await ownerToolApproval(agent, tool, options);
		if (ownerApproval !== undefined) return ownerApproval;
	}
	if (autonomy) {
		const reason = humanBoundary
			? "critical or destructive action requires human approval"
			: autonomousDecision.reason;
		emitGovernanceAuditEvent(agent, tool, "destructive_denied", reason);
		return approvalFailure(
			`Human approval required: ${reason}. Route this action through Home's approval flow. No side effect was executed.`,
		);
	}

	// A tenant credential or remote MCP connection is authority over a third
	// party, not merely another implementation detail of a scoped Tedix tool.
	// Code Mode has no synchronous approval channel, so once the tedi policy-pack
	// rollout switch is enabled an absent D1 policy must not silently inherit the
	// broad first-party agent self-confirm below. The
	// owning app/tool row must make the posture explicit first; then the existing
	// once/always grant, work-item, explicit-confirmation, and legacy auto-confirm
	// paths retain their established semantics. Tedix-managed MCP hosts stay on
	// the first-party path because their authorization is enforced inside Tedix.
	const unconfiguredThirdPartyTransport = thirdPartyTransport(tool);
	if (
		options?.autoConfirmAgent &&
		callerIsAgent(agent, options.extra) &&
		unconfiguredThirdPartyTransport &&
		readConfiguredApprovalPolicy(agent, tool) === null &&
		(await requiresExplicitThirdPartyApprovalPolicy(agent))
	) {
		emitGovernanceAuditEvent(
			agent,
			tool,
			"destructive_denied",
			"third_party_approval_policy_required",
			{ transport: unconfiguredThirdPartyTransport },
		);
		return approvalFailure(
			`Action "${tool.toolId}" was not approved: destructive ${unconfiguredThirdPartyTransport}-transport tools require an explicit approval policy configured for the app before autonomous Code Mode can execute them. Route this write through Home's parked approval flow or configure the tool's intended approval policy. No side effect was executed.`,
		);
	}

	// Stateless command clients have no reverse request channel for legacy
	// elicitation. Let a destructive tool opt into a one-round confirmation by
	// declaring `confirmDestructive` in its own schema and sending it alongside a
	// non-empty reason. This is still explicit, auditable consent; omitted/false
	// values continue through MRTR/elicitation and fail closed when unavailable.
	if (
		options?.args?.confirmDestructive === true &&
		!configuredApproval &&
		!callerIsAgent(agent, options.extra)
	) {
		const reason = approvalReason({ reason: options.args.reason });
		if (!reason) {
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				"missing_reason",
			);
			return approvalFailure(
				`Action "${tool.toolId}" was not approved because a reason is required. No side effect was executed.`,
			);
		}
		emitGovernanceAuditEvent(agent, tool, "destructive_approved", reason);
		console.log(
			`[governance] ${tool.toolId} approved via explicit stateless confirmation with reason: ${reason}`,
		);
		reportApprovalEvidence(options, {
			kind: "self_confirmation",
			approverId: callerActorId(agent),
			approvedAt: new Date().toISOString(),
			singleUse: false,
			reason: evidenceReason(reason),
		});
		return null;
	}

	// Legacy confirmation cannot override a critical or destructive boundary.
	if (
		options?.autoConfirmAgent &&
		callerIsAgent(agent, options?.extra) &&
		!humanBoundary &&
		!configuredApproval &&
		risk === "bounded_write"
	) {
		const actorType = normalizeCallerIdentity(
			agent.callerIdentity ?? { authType: "tedi" },
		).actorType;
		const reason = `autonomous ${actorType} self-approval (Code Mode)`;
		return automaticApproval(reason, "legacy_agent_confirmation", {
			agentAutoConfirm: true,
		});
	}

	// A runner cannot deliver an elicitation to a person. The exact-call approval
	// route binds the request to its admitted Work and designated approver.
	if (runnerSession) {
		if (
			!agent.app?.organizationId ||
			identity.organizationId !== agent.app.organizationId
		)
			return approvalFailure(
				`Action "${tool.toolId}" requires approval. Use a runner enrolled in the tool's organization. No side effect was executed.`,
			);
		if (tool.config?.transport !== "rpc" && tool.config?.transport !== "mcp")
			return approvalFailure(
				`Action "${tool.toolId}" requires approval. Configure the operation as a scoped RPC or connected MCP tool to request approval from a runner. No side effect was executed.`,
			);
		const approval = await ownerToolApproval(agent, tool, options);
		if (approval !== undefined) return approval;
		return approvalFailure(
			`Action "${tool.toolId}" requires approval. Use an enrolled runner with one live Attempt on accepted Work whose accountable owner is an active organization owner or admin. No side effect was executed.`,
		);
	}

	const extra = options?.extra;
	const modern = servingConnectionIsModern(extra);
	const allowSyncMrtr = options?.allowSyncMrtr !== false;
	const displayName = tool.title?.trim() || tool.toolId;

	// ── Synchronous MRTR (input_required round-trip) ──
	// This approval request uses form elicitation. Code Mode permits the
	// round-trip only before any tool has dispatched.
	if (
		allowSyncMrtr &&
		(clientDeclaresFormElicitation(extra?._meta) ?? !modern) &&
		(callerIsAgent(agent, extra) || modern)
	) {
		const responses = readInputResponses(extra);
		// First touch (no echoed state) → ask for approval via input_required.
		if (!responses) {
			return buildInputRequiredResult(
				agent,
				tool,
				displayName,
				options?.requestBinding,
			);
		}
		// Retry: the requestState MUST verify (integrity-tagged, bound to this
		// tool + org, unexpired) before the gate opens.
		const verification = await verifyRequestState({
			requestState: responses.requestState,
			toolId: tool.toolId,
			organizationId: agent.app?.organizationId ?? "",
			subjectUserId: agent.callerIdentity?.userId,
			requestBinding: options?.requestBinding,
			signingKey: resolveRequestStateKey(
				agent.env as { PLATFORM_SERVICE_TOKEN?: string } | undefined,
			),
		});
		if (!verification.ok) {
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				`invalid_request_state:${verification.reason}`,
			);
			return approvalFailure(
				`Action "${tool.toolId}" was not approved: the requestState is invalid (${verification.reason}). Re-issue the call to obtain a fresh approval round. No side effect was executed.`,
			);
		}
		const reason = approvalReason(responses.content);
		if (!reason) {
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				"missing_reason",
			);
			return approvalFailure(
				`Action "${tool.toolId}" was not approved because a reason is required. No side effect was executed.`,
			);
		}
		emitGovernanceAuditEvent(agent, tool, "destructive_approved", reason);
		console.log(
			`[governance] ${tool.toolId} approved via sync-MRTR with reason: ${reason}`,
		);
		// The answerer saw the input request `buildApprovalInputRequest`
		// builds for this display name; the same call rebuilds it here. The
		// signed state stays valid for its lifetime, so it is not single use.
		reportApprovalEvidence(options, {
			kind: "elicitation",
			approverId: callerActorId(agent),
			approvedAt: new Date().toISOString(),
			presentedHash: await hashValue(buildApprovalInputRequest(displayName)),
			...(verification.payload.binding && options?.requestBindingArgsHash
				? { boundArgsHash: options.requestBindingArgsHash }
				: {}),
			singleUse: false,
			reason: evidenceReason(reason),
		});
		return null;
	}

	if (modern) {
		return approvalFailure(
			`Action "${tool.toolId}" requires approval. Use an elicitation-capable client and a separate Code Mode call before any other tool dispatch. No side effect was executed.`,
		);
	}

	// Request-scoped transports cannot deliver server-to-client requests.
	emitGovernanceAuditEvent(
		agent,
		tool,
		"destructive_denied",
		"elicitation_unavailable",
	);
	console.warn(
		`[governance] ${tool.toolId} destructive approval unavailable; denied before side effect`,
	);
	return approvalFailure(
		`Action "${tool.toolId}" was not approved because destructive approval is unavailable. No side effect was executed. Retry with confirmDestructive:true and a non-empty reason, or use a client that can fulfil the input_required round-trip.`,
	);
}
