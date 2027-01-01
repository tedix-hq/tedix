import { SIGNED_IN_ONLY_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";
import type { SignedInRole } from "@tedix/api-contract/utils/signed-in-route";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import {
	trustedRecipientEmailAction,
	trustedRecipientSkipsCard,
} from "@tedix/api-contract/utils/email-trusted-recipients";
import {
	parseToolPolicyMetadata,
	type ToolAnnotations,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import { WORKSPACE_VIEWER_META_KEY } from "@tedix/auth/workspace-viewer-token";
import { connectedProviderId } from "@tedix/mcp-shared/auth/tool-scopes";
import { hashValue } from "@tedix/agent-governance/hash";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveFreshExternalAgentAihAuthority } from "../external-agent-aih-authority";
import { evaluateMcpToolScopeAuthorization } from "./codemode-auth";
import type { CallerIdentity } from "./caller-identity";
import { declaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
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
	cmsDraftPreviewSite,
	privateDraftPreviewSite,
} from "./cms-draft-preview";
import { restoreApprovedTedi } from "./owner-tool-replay-tedi";
import {
	isTedixOwnedChannelPublishBoundary,
	readApprovalPolicy,
} from "./approval-policy";

/**
 * Whether this call is the platform's replay of an owner tool approval: the
 * API runs the stored call once after approval, as the kernel, naming the
 * requester as the acting user and the request in `_meta`. The receipt is
 * then matched and consumed for exactly this tool and these arguments.
 */
export function isOwnerApprovalReplayCall(
	agent: Pick<ApprovalContext, "app" | "callerIdentity">,
	options?: Pick<DestructiveApprovalOptions, "extra">,
): boolean {
	return (
		typeof options?.extra?._meta?.["com.tedix/approvalRequestId"] ===
			"string" &&
		agent.callerIdentity?.kernel === true &&
		agent.callerIdentity.authType === "service" &&
		// The gateway binds a kernel caller to the human's primary tedi
		// (`shouldBindHumanToTedi`), so `tediId` is set on every replay; the
		// receipt is matched to the requester's user id, never to that tedi.
		Boolean(agent.callerIdentity.userId) &&
		Boolean(agent.app?.organizationId)
	);
}

/** Whether governance matched an approval receipt that lets this call run as the kernel. */
export function isApprovedReplayCall(
	agent: Pick<ApprovalContext, "app" | "callerIdentity">,
	options?: Pick<DestructiveApprovalOptions, "extra">,
): boolean {
	return (
		isHomeApprovalCall(agent, options) ||
		isOwnerApprovalReplayCall(agent, options)
	);
}

const OWNER_APPROVAL_ERROR_CODES = new Set([
	"FORBIDDEN",
	"NOT_FOUND",
	"BAD_REQUEST",
]);

/** The API's typed refusal, when it is one people can act on; otherwise null. */
function ownerApprovalRefusal(error: unknown): string | null {
	if (!error || typeof error !== "object") return null;
	const { code, message } = error as { code?: unknown; message?: unknown };
	return typeof code === "string" &&
		OWNER_APPROVAL_ERROR_CODES.has(code) &&
		typeof message === "string" &&
		message.length > 0
		? `${code}: ${message.slice(0, 300)}`
		: null;
}

/**
 * The role a signed-in person needs for a call that no approval card can run.
 * The kernel replay of an approved card is not a signed-in person. Routes
 * declare this with a `signedInOnly` tag in their contract; certification
 * runs of a skill are the one case decided by an argument. The generated list
 * stands in for the contract, which takes about 60 MB and 0.3 s to load.
 */
function signedInRoleNeeded(
	tool: ApprovalTool,
	args: Record<string, unknown> | undefined,
): SignedInRole | undefined {
	if (tool.config?.transport !== "rpc") return undefined;
	const endpoint = tool.config.endpoint;
	if (typeof endpoint !== "string") return undefined;
	if (endpoint === "skills/runWorkflow" && args?.certification === true)
		return "admin_or_owner";
	return SIGNED_IN_ONLY_ROUTES.get(
		endpoint.split("/").filter(Boolean).join("/"),
	);
}

function signedInOnlyFailure(
	tool: ApprovalTool,
	role: SignedInRole,
): CallToolResult {
	const who =
		role === "owner" ? "organization owner" : "organization owner or admin";
	return approvalFailure(
		`Only a signed-in ${who} can do "${tool.toolId}". An approval card could not run it, so none was created. Ask an ${who} to run it in Tedix OS or with their own Tedix CLI login.${tool.config?.endpoint === "skills/runWorkflow" ? " For a draft skill, use Test run on the draft skill's page." : ""}`,
	);
}

/**
 * Hash the configuration used to dispatch the call, excluding catalog names.
 * Resolve mount metadata to the same source and organization on either gateway.
 */
export function ownerToolDispatchHash(
	agent: ApprovalContext,
	tool: ApprovalTool,
) {
	const { _aggregateNamespace, _sourceAppSlug, _sourceAppLogoUrl, ...config } =
		tool.config ?? {};
	return hashValue({
		...config,
		_sourceAppId: config._sourceAppId ?? agent.appId,
		_sourceAuthRequired:
			config._sourceAuthRequired ?? tool.authRequired ?? false,
		_sourceVisibility: config._sourceVisibility ?? tool.visibility ?? "public",
		_multiOrgOrganizationId:
			config._multiOrgOrganizationId ?? agent.app?.organizationId,
		// If multiple input fields map to one parameter, the last one wins.
		paramMap: isRecord(config.paramMap)
			? Object.entries(config.paramMap)
			: config.paramMap,
	});
}

/**
 * Park a user call in the canonical OS queue. Approval runs the stored call
 * once (the API replays it as the kernel), or the requester may retry the
 * identical call with the request id before that replay happens; either way
 * the approval is consumed exactly once.
 */
export async function ownerToolApproval(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options?: DestructiveApprovalOptions,
): Promise<CallToolResult | null | undefined> {
	const identity = agent.callerIdentity;
	if (
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "externalAgentIdentity/endSession"
	)
		return approvalFailure(
			"Only the original verified agent session can end itself. Finish from that session with its own client. An owner approval cannot run this call.",
		);
	// A person calling directly is the signed-in caller the route wants; the
	// API checks their role. Agents and the approval replay are not.
	const signedInRole =
		isOwnerApprovalReplayCall(agent, options) ||
		(callerIsUserPrincipalPath(agent) &&
			!identity?.ownerHostSessionId &&
			!identity?.externalAgentPrincipalId)
			? undefined
			: signedInRoleNeeded(tool, options?.args);
	if (signedInRole) return signedInOnlyFailure(tool, signedInRole);
	const requestingAgent =
		identity?.authType === "external_agent" &&
		identity.externalAgentPrincipalId &&
		identity.externalAgentSessionId &&
		identity.externalAgentClientRecordId &&
		(tool.config?.transport === "rpc" || tool.config?.transport === "mcp") &&
		!options?.sensitiveDataEgress
			? {
					principalId: identity.externalAgentPrincipalId,
					sessionId: identity.externalAgentSessionId,
					clientRecordId: identity.externalAgentClientRecordId,
				}
			: undefined;
	// A tedi answering a workspace chat asks for the person who wrote to it. The
	// API checks the chat's signature; without one there is nobody to ask for.
	const workspaceViewer = options?.extra?._meta?.[WORKSPACE_VIEWER_META_KEY];
	const requestingTedi =
		identity?.authType === "tedi" &&
		identity.tediId &&
		typeof workspaceViewer === "string" &&
		!options?.sensitiveDataEgress
			? {
					tediId: identity.tediId,
					scopes: identity.scopes ?? [],
					workspaceViewer,
				}
			: undefined;
	const toolConfig = tool.config as ToolConfig | null | undefined;
	// An organization rule that asks for review still asks.
	const linkWithheld =
		requestingTedi !== undefined &&
		options?.tenantPolicyCandidate?.effect.disposition !== "ask" &&
		options?.nativePolicyCandidate?.effect.disposition !== "ask" &&
		privateDraftPreviewSite(
			agent.env,
			toolConfig,
			identity,
			options?.extra?._meta,
		) !== undefined;
	if (
		!(
			callerIsUserPrincipalPath(agent) ||
			requestingAgent ||
			requestingTedi ||
			(options?.sensitiveDataEgress &&
				agent.callerIdentity?.kernel === true &&
				agent.callerIdentity.authType === "service") ||
			isOwnerApprovalReplayCall(agent, options)
		) ||
		!agent.callerIdentity ||
		(!agent.callerIdentity.userId && !requestingAgent && !requestingTedi) ||
		!agent.app?.organizationId ||
		!agent.apiClient?.mcpGovernance?.requestOwnerToolApproval
	)
		return undefined;
	const replay = isOwnerApprovalReplayCall(agent, options);
	const requiredRole = parseToolPolicyMetadata(
		tool.meta as Record<string, unknown>,
	)?.requiredRole;
	try {
		const approvalRequestId = requestingTedi
			? undefined
			: options?.extra?._meta?.["com.tedix/approvalRequestId"];
		const approvalRequesterUserId =
			options?.extra?._meta?.["com.tedix/approvalRequesterUserId"];
		if (!replay && !approvalRequestId) {
			const problem = await options?.checkReplayInput?.();
			if (problem)
				return approvalFailure(
					`${tool.toolId}: ${problem}. Check the tool inputs. No approval was requested.`,
				);
		}
		const configHash = await sha256Hex(JSON.stringify(tool.config ?? {}));
		const workspaceTargetRaw = replay
			? options?.extra?._meta?.["com.tedix/workspaceConnectionTarget"]
			: undefined;
		const workspaceTarget =
			workspaceTargetRaw &&
			typeof workspaceTargetRaw === "object" &&
			!Array.isArray(workspaceTargetRaw)
				? (workspaceTargetRaw as Record<string, unknown>)
				: undefined;
		if (
			workspaceTargetRaw !== undefined &&
			(!workspaceTarget ||
				workspaceTarget.configHash !== configHash ||
				workspaceTarget.transport !== tool.config?.transport ||
				typeof workspaceTarget.workspaceId !== "string" ||
				typeof workspaceTarget.conversationId !== "string" ||
				typeof workspaceTarget.resourceHash !== "string" ||
				typeof workspaceTarget.accountHash !== "string")
		)
			return approvalFailure(
				"The reviewed workspace connection changed. No side effect was executed.",
			);
		const declaredClass = declaredToolClass({
			writeCapability: tool.writeCapability,
			meta: tool.meta as Record<string, unknown> | null | undefined,
		});
		const approval =
			await agent.apiClient.mcpGovernance.requestOwnerToolApproval({
				organizationId: agent.app.organizationId,
				// A tedi's own user id is its machine credential, never a person.
				...(requestingTedi
					? { requestingTedi }
					: {
							userId:
								replay && typeof approvalRequesterUserId === "string"
									? approvalRequesterUserId
									: agent.callerIdentity.userId,
						}),
				...(cmsDraftPreviewSite(agent.env, toolConfig) !== undefined
					? {
							draftPreview: linkWithheld
								? ("link_withheld" as const)
								: ("review" as const),
						}
					: {}),
				...(replay ? { replayUserId: agent.callerIdentity.userId } : {}),
				...(requestingAgent ? { requestingAgent } : {}),
				directUserCall:
					callerIsUserPrincipalPath(agent) &&
					!identity?.ownerHostSessionId &&
					!identity?.externalAgentPrincipalId &&
					!replay,
				...(identity?.requestWorkItemId
					? { workItemId: identity.requestWorkItemId }
					: {}),
				appSlug: agent.appSlug ?? "",
				toolId: tool.toolId,
				target: workspaceTarget ?? {
					...(options?.sensitiveDataEgress
						? { sensitiveDataEgress: options.sensitiveDataEgress }
						: {}),
					...(requiredRole ? { requiredRole } : {}),
					transport: tool.config?.transport ?? "rpc",
					endpoint: tool.config?.endpoint ?? null,
					mcpToolName: tool.config?.mcpToolName ?? null,
					...(tool.config?.transport === "mcp"
						? { mcpServerUrl: tool.config.mcpServerUrl ?? null }
						: {}),
					providerId: connectedProviderId(tool),
					configHash,
					dispatchHash: await ownerToolDispatchHash(agent, tool),
					...(options?.tenantPolicyCandidate
						? {
								tenantPolicyBinding: {
									descriptor: options.tenantPolicyCandidate.descriptor,
									descriptorDigest:
										options.tenantPolicyCandidate.descriptorDigest,
									revisionId: options.tenantPolicyCandidate.revisionId,
									ruleDigest: options.tenantPolicyCandidate.ruleDigest,
								},
							}
						: {}),
				},
				args: JSON.parse(JSON.stringify(options?.args ?? {})),
				...(typeof approvalRequestId === "string" ? { approvalRequestId } : {}),
				...(declaredClass ? { declaredClass } : {}),
			});
		if (approval.approved) {
			if (approval.replayAgent) {
				if (
					!replay ||
					tool.config?.transport !== "rpc" ||
					!agent.env ||
					!options?.onOwnerToolAgentVerified
				)
					return approvalFailure("The requesting agent could not be restored.");
				const {
					principalId,
					sessionId,
					clientRecordId,
					clientId,
					mcpServerId,
				} = approval.replayAgent;
				const organizationId = agent.app.organizationId;
				const authority = await resolveFreshExternalAgentAihAuthority(
					agent.env,
					{
						...approval.replayAgent,
						organizationId,
					},
				);
				if (!authority)
					return approvalFailure(
						"The requesting agent's credential is no longer active.",
					);
				const caller: CallerIdentity = {
					authType: "external_agent",
					organizationId,
					scopes: authority.scopes,
					clientId,
					externalAgentPrincipalId: principalId,
					externalAgentSessionId: sessionId,
					externalAgentClientRecordId: clientRecordId,
					externalAgentMcpServerId: mcpServerId,
				};
				const namespace = resolveMcpToolNamespace(
					tool,
					agent.appMetadata?.mcpConfig?.codeModeNamespaces,
				);
				if (
					!evaluateMcpToolScopeAuthorization(
						{ appMetadata: agent.appMetadata ?? {}, callerIdentity: caller },
						tool,
						namespace,
						{ toolCall: { arguments: options.args } },
					).authorized
				)
					return approvalFailure(
						"The requesting agent no longer has the scope for this tool.",
					);
				options.onOwnerToolAgentVerified(caller);
			} else if (approval.replayTedi) {
				if (!replay || !agent.env || !options?.onOwnerToolAgentVerified)
					return approvalFailure("The requesting tedi could not be restored.");
				const restored = await restoreApprovedTedi(
					{ env: agent.env, appMetadata: agent.appMetadata ?? {} },
					tool,
					approval.replayTedi,
					agent.app.organizationId,
					options.args,
				);
				if ("refusal" in restored) return approvalFailure(restored.refusal);
				options.onOwnerToolAgentVerified(restored.caller);
			} else if (replay && approval.approvedUserId)
				options?.onOwnerToolVerified?.(approval.approvedUserId);
			const candidate = options?.tenantPolicyCandidate;
			const policy = {
				configHash,
				...(candidate
					? {
							revisionId: candidate.revisionId,
							ruleDigest: candidate.ruleDigest,
							descriptorDigest: candidate.descriptorDigest,
						}
					: {}),
			};
			// A direct owner/admin call has no request: the caller decided.
			// `read_allowed` is a checked connection read with no approval policy.
			// `private_preview` is a website draft shown only to who asked.
			reportApprovalEvidence(
				options,
				approval.status === "self_authorized"
					? {
							kind: "self_authorized",
							approverId: approval.approvedUserId ?? callerActorId(agent),
							approvedAt: new Date().toISOString(),
							singleUse: false,
							policy,
						}
					: approval.status === "read_allowed" ||
						  approval.status === "private_preview"
						? {
								kind: "policy",
								approverId: `policy:${approval.status}`,
								approvedAt: new Date().toISOString(),
								singleUse: false,
								policy: { ...policy, ruleId: approval.status },
							}
						: {
								kind: "owner_request",
								approverId:
									approval.evidence?.approverId ??
									approval.approvedUserId ??
									"unknown",
								approvedAt:
									approval.evidence?.approvedAt ?? new Date().toISOString(),
								...(approval.evidence
									? { presentedHash: approval.evidence.presentedHash }
									: {}),
								...(approval.approvalRequestId
									? { approvalRequestId: approval.approvalRequestId }
									: {}),
								boundArgsHash: await approvalArgsHash(options?.args),
								singleUse: true,
								policy,
							},
			);
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_approved",
				"owner_tool_approval",
				{
					approvalRequestId: approval.approvalRequestId,
					...(approval.replayAgent
						? {
								actor: `external_agent:${approval.replayAgent.principalId}`,
								externalAgentPrincipalId: approval.replayAgent.principalId,
								externalAgentSessionId: approval.replayAgent.sessionId,
							}
						: approval.replayTedi
							? {
									actor: `tedi:${approval.replayTedi.tediId}`,
									subjectUserId: agent.callerIdentity.userId,
								}
							: replay
								? {
										actor: `kernel on behalf of user:${agent.callerIdentity.userId}`,
										delegationMode: "kernel",
										subjectUserId: agent.callerIdentity.userId,
									}
								: {}),
				},
				replay && !approval.replayAgent && !approval.replayTedi
					? agent.callerIdentity.userId
					: undefined,
			);
			return null;
		}
		const used =
			approval.status === "consumed" ||
			approval.status === "executed" ||
			approval.status === "failed";
		return {
			...approvalFailure(
				used
					? `Request ${approval.approvalRequestId} was already used (${approval.status}); an approval runs once. See ${approval.url}. No side effect was executed.`
					: replay
						? `Request ${approval.approvalRequestId} is ${approval.status}, so the approved call did not run. No side effect was executed.`
						: approval.forEarlierCall
							? `Your earlier call of this tool for this Work already waits for approval in request ${approval.approvalRequestId}: ${approval.url}. Approving runs that earlier call, not this one. Call again once it is decided. No side effect was executed.`
							: `Human approval required. Request ${approval.approvalRequestId} (${approval.status}): ${approval.url}. Approving in Tedix OS runs this exact call once. No side effect was executed.`,
			),
			_meta: { "com.tedix/approval": approval },
		};
	} catch (error) {
		// Log the failure class and typed code only, never the message or args.
		console.warn("[governance] owner_tool_approval_unavailable", {
			errorClass:
				error instanceof Error ? error.constructor.name : typeof error,
			code:
				error && typeof error === "object" && "code" in error
					? String((error as { code: unknown }).code)
					: undefined,
			organizationId: agent.app.organizationId,
			callerOrganizationId: agent.callerIdentity.organizationId,
			appSlug: agent.appSlug,
			toolId: tool.toolId,
		});
		const refusal = ownerApprovalRefusal(error);
		return approvalFailure(
			refusal
				? `Owner tool approval was refused (${refusal}). No side effect was executed.`
				: "Owner tool approval is unavailable. No side effect was executed.",
		);
	}
}

/**
 * Whether this call is a kernel replay of a Home approval. Once
 * {@link requireDestructiveToolApproval} returns null for such a call, its
 * receipt matched this exact tool and arguments.
 */
export function isHomeApprovalCall(
	agent: Pick<ApprovalContext, "app" | "callerIdentity">,
	options?: Pick<DestructiveApprovalOptions, "extra">,
): boolean {
	return (
		typeof options?.extra?._meta?.["com.tedix/homeApprovalRequestId"] ===
			"string" &&
		agent.callerIdentity?.kernel === true &&
		agent.callerIdentity.authType === "service" &&
		// Agent-started policy approvals have no human. The API verifies their
		// stored starting agent and claimed run before consuming the exact call.
		Boolean(agent.app?.organizationId)
	);
}

/**
 * The trusted-recipient exception to the external-message card. Applies only
 * to a tedi's own `sendEmail` / `replyEmail` RPC with no other reserved class,
 * no explicit approval policy and no organization policy asking for review.
 * The decision comes from apps/api, which reads the stored list (and a reply's
 * recipient) from D1; arguments name recipients, never trust.
 */
export async function resolveTrustedRecipientSkip(
	agent: ApprovalContext,
	tool: ApprovalTool,
	annotations: ToolAnnotations | null | undefined,
	options: DestructiveApprovalOptions | undefined,
): Promise<{ senderTediId: string; addresses: string[] } | null> {
	const args = options?.args;
	const endpoint =
		tool.config?.transport === "rpc" && typeof tool.config.endpoint === "string"
			? tool.config.endpoint
			: undefined;
	const kind = trustedRecipientEmailAction(endpoint);
	if (
		!kind ||
		!args ||
		annotations?.destructiveHint === true ||
		tool.writeCapability === "destructive" ||
		isTedixOwnedChannelPublishBoundary(agent, tool) ||
		readApprovalPolicy(agent, tool) ||
		options?.tenantPolicyCandidate?.effect.disposition === "ask" ||
		options?.nativePolicyCandidate?.effect.disposition === "ask" ||
		!agent.apiClient?.tediEmail?.resolveTrustedRecipientSend
	)
		return null;
	const caller = agent.callerIdentity;
	const actingTediId =
		caller?.authType === "tedi" ||
		(caller?.authType === "service" && !caller.kernel && caller.skillRunId)
			? caller.tediId
			: undefined;
	const aggregateTediId =
		typeof tool.config?._aggregateTediId === "string"
			? tool.config._aggregateTediId
			: undefined;
	const argTediId = typeof args.tediId === "string" ? args.tediId : undefined;
	const senderTediId = aggregateTediId ?? argTediId;
	if (
		!actingTediId ||
		actingTediId !== senderTediId ||
		(aggregateTediId && argTediId && aggregateTediId !== argTediId) ||
		(caller?.organizationId &&
			agent.app?.organizationId &&
			caller.organizationId !== agent.app.organizationId)
	)
		return null;
	const reserved = humanReservedActionClasses(
		`${agent.appSlug ?? ""}:${tool.toolId} ${endpoint}`,
	);
	const addresses = (value: unknown): string[] | null => {
		if (value === undefined) return [];
		if (!Array.isArray(value)) return null;
		const out: string[] = [];
		for (const entry of value) {
			const email = typeof entry === "string" ? entry : entry?.email;
			if (typeof email !== "string") return null;
			out.push(email);
		}
		return out;
	};
	const to = kind === "send" ? addresses(args.to) : [];
	const cc = addresses(args.cc);
	const bcc = addresses(args.bcc);
	if (!to || !cc || !bcc) return null;
	try {
		const decision =
			await agent.apiClient.tediEmail.resolveTrustedRecipientSend({
				tediId: senderTediId,
				actingTediId,
				kind,
				...(to.length ? { to } : {}),
				...(cc.length ? { cc } : {}),
				...(bcc.length ? { bcc } : {}),
				...(kind === "reply" && typeof args.threadId === "string"
					? { threadId: args.threadId }
					: {}),
				...(kind === "reply" && typeof args.messageId === "string"
					? { messageId: args.messageId }
					: {}),
			});
		return trustedRecipientSkipsCard({ reservedClasses: reserved, decision })
			? { senderTediId, addresses: decision.addresses }
			: null;
	} catch {
		// The ordinary approval path still applies.
		return null;
	}
}
