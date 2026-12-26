import { sha256Hex } from "@tedix/worker-kit/crypto";
import { sanitizeToolName } from "@cloudflare/codemode";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import {
	type ApprovalContext,
	type ApprovalTool,
	type DestructiveApprovalOptions,
	approvalFailure,
	approvalArgsHash,
	reportApprovalEvidence,
	emitGovernanceAuditEvent,
} from "./governance";
import { tryResolveApprovalGrant } from "./approval-policy";
import { homeConnectionBinding } from "./home-connection-binding";
import {
	isOwnerApprovalReplayCall,
	ownerToolApproval,
	isHomeApprovalCall,
} from "./owner-tool-approval";

export async function lookupGrantStage(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
	organizationApproval: () => Promise<CallToolResult | null>,
): Promise<CallToolResult | null | undefined> {
	const grantApproval = await tryResolveApprovalGrant(agent, tool);
	if (!grantApproval) return undefined;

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

export async function replayHomeApprovalStage(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
	approvalRequestId: unknown,
	userId: string | undefined,
): Promise<CallToolResult | null | undefined> {
	if (
		isHomeApprovalCall(agent, options) &&
		typeof approvalRequestId === "string" &&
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
			const connectionBinding = homeConnectionBinding(tool.config);
			const approval =
				await agent.apiClient?.mcpGovernance.resolveHomeToolApproval({
					organizationId: agent.app.organizationId,
					userId: userId,
					credential: agent.callerIdentity?.userId ? "user" : "tenant",
					appSlug: agent.appSlug ?? "",
					toolName,
					args: JSON.parse(JSON.stringify(options?.args ?? {})),
					approvalRequestId,
					...(connectionBinding
						? { connectionBinding: await sha256Hex(connectionBinding) }
						: {}),
				});
			if (
				approval?.approved &&
				(!connectionBinding || approval.connectionAuthorized)
			) {
				if (connectionBinding)
					options?.onHomeConnectionVerified?.({
						binding: connectionBinding,
						organizationId: agent.app.organizationId,
						...(approval.startedByPerson ? { startedByPerson: true } : {}),
					});
				if (approval.initiatingAgentPrincipalId)
					options?.onHomeAgentVerified?.(approval.initiatingAgentPrincipalId);
				reportApprovalEvidence(options, {
					kind: "home_request",
					approverId: approval.evidence?.approverId ?? "unknown",
					approvedAt: approval.evidence?.approvedAt ?? new Date().toISOString(),
					...(approval.evidence
						? { presentedHash: approval.evidence.presentedHash }
						: {}),
					approvalRequestId: approvalRequestId,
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
						approvalRequestId: approvalRequestId,
						actor: userId ? `kernel on behalf of user:${userId}` : "kernel",
						delegationMode: "kernel",
						subjectUserId: userId,
					},
					userId,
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
	return undefined;
}

export async function replayOwnerApprovalStage(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
): Promise<CallToolResult | null | undefined> {
	if (!isOwnerApprovalReplayCall(agent, options)) return undefined;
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
