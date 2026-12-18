import { getInternalApiClient } from "@tedix/api-client/internal";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { resolveFreshExternalAgentAihAuthority } from "../external-agent-aih-authority";
import { prepareMachineProviderProof } from "./tenant-machine-probe";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	evaluateOrganizationApprovalPolicy,
	organizationApprovalRisk,
} from "@tedix/api-contract/utils/organization-approval-policy";
import {
	humanReservedActionClasses,
	isPlatformCriticalActionType,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { decideAutoApproval } from "@tedix/api-contract/utils/approval-policy";
import {
	ToolActionTypeSchema,
	type ToolAnnotations,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import { sensitiveDataLatchRefusal } from "@tedix/api-contract/schemas/sensitive-data-latch";
import { boundedStep } from "./phase-timings";
import { callerRunRef, type LatchLookup } from "./sensitive-data-latch";
import { preDispatchUnavailableToolResult } from "@tedix/mcp-shared/tool-result";
import type { ServerContext } from "./server-context";
import { resolveToolRiskPolicy } from "./tool-risk-policy";
import {
	type ApprovalContext,
	type ApprovalTool,
	type DestructiveApprovalOptions,
	approvalFailure,
	callerActorId,
	approvalArgsHash,
	reportApprovalEvidence,
	emitGovernanceAuditEvent,
} from "./governance";
import {
	isTedixOwnedChannelPublishBoundary,
	readApprovalPolicy,
} from "./approval-policy";
import {
	ownerToolApproval,
	resolveTrustedRecipientSkip,
} from "./owner-tool-approval";

type TransportPolicyRead = (
	organizationId: string,
) => ReturnType<
	ServerContext["apiClient"]["mcpGovernance"]["resolveAgentTransportPolicy"]
>;

export function automaticApprovalChecks(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
	latchRunRef: ReturnType<typeof callerRunRef>,
	sensitiveLatch: () => Promise<LatchLookup>,
	transportPolicy?: TransportPolicyRead,
) {
	const organizationApproval = async (): Promise<CallToolResult | null> => {
		try {
			const organizationId = agent.app?.organizationId;
			const policy =
				organizationId && transportPolicy
					? await transportPolicy(organizationId)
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
				const organizationId = agent.app.organizationId;
				const record = agent.apiClient.mcpGovernance.recordPolicyToolApproval;
				const receipt = await boundedStep(agent, "record_policy_approval", () =>
					record({
						organizationId,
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
					}),
				);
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
	return { automaticApproval, organizationApproval };
}

export async function checkPolicyCandidates(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
	annotations: ToolAnnotations | null | undefined,
	automaticApproval: ReturnType<
		typeof automaticApprovalChecks
	>["automaticApproval"],
): Promise<CallToolResult | null | undefined> {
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
	return undefined;
}
