import { outboundTraceMeta } from "@tedix/mcp-shared/trace-context";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import {
	isTerminalUsageEndpoint,
	PERSON_TERMINAL_HEADER,
} from "@tedix/api-contract/utils/billing-figure-tools";
import {
	WORKSPACE_VIEWER_HEADER,
	WORKSPACE_VIEWER_META_KEY,
} from "@tedix/auth/workspace-viewer-token";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";
import { delegatedMachineScopes } from "@tedix/mcp-shared/auth/scopes";
import type { ToolExecutionContext } from "./handler-types";
import { resolveRpcOrganizationId } from "./handler-caller-scope";
import {
	homeApprovedToolScopes,
	isPublicRpcToolExecution,
} from "./handler-egress";
import { applyMcpCustomHeaders } from "./handler-external-request";
import {
	TEDIX_KERNEL_RUN_META_KEY,
	TEDIX_WORK_ITEM_META_KEY,
	TEDIX_TRACE_BUNDLE_META_KEY,
	metaString,
} from "./handler-request-context";
import { readToolConfigExtension } from "./tool-config-extensions";
import { applyWorkflowExecutionHeaders } from "./workflow-execution-headers";

export async function buildRpcToolHeaders(
	params: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	endpoint: string,
	transport: string,
	verifiedCredentialTediActor: string | null,
): Promise<{ headers: Record<string, string>; orgId: string | undefined }> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};

	headers["X-Service-Binding"] = "true";
	const lineageHeaders = [
		[TEDIX_KERNEL_RUN_META_KEY, "X-Tedix-Kernel-Run-Id"],
		[TEDIX_WORK_ITEM_META_KEY, "X-Tedix-Work-Item-Id"],
		[TEDIX_TRACE_BUNDLE_META_KEY, "X-Tedix-Trace-Bundle-Id"],
	] as const;
	for (const [metaKey, headerName] of lineageHeaders) {
		const value = metaString(ctx.requestMeta, metaKey);
		if (value) headers[headerName] = value.slice(0, 512);
	}
	Object.assign(headers, outboundTraceMeta(ctx.traceId));
	if (ctx.executionId) {
		headers["X-Tedix-Mcp-Execution-Id"] = ctx.executionId;
	}
	headers["X-Tedix-Mcp-Tool-Id"] = ctx.toolId;
	const forwardCallerUser =
		!isPublicRpcToolExecution(ctx, config) &&
		ctx.bearerToken &&
		(ctx.callerIdentity?.authType === "oauth" ||
			ctx.callerIdentity?.authType === "user");
	// Tools may opt into forwarding the authenticated caller's user ID (a
	// claim, not the JWT) on the service-binding call — e.g. Home direct reads
	// act under the user's speaker authority (docs/engineering/product/tedix-os.md). This keeps the
	// service-binding auth/permissions (no forwarded-user RBAC path) and only
	// adds the id so the kernel can resolve the user's own provider connection.
	// A Home/kernel call (trusted service binding, bound to the user's
	// primary tedi) always names the human it acts for, so apps/api can let
	// that member reach their own private Workspace and nobody else's.
	const kernelActingUser =
		ctx.callerIdentity?.authType === "service" &&
		ctx.callerIdentity.kernel === true;
	const forwardActingUser =
		(readToolConfigExtension(config, "_forwardCallerAuth") === true ||
			kernelActingUser) &&
		Boolean(ctx.callerIdentity?.userId);
	if (forwardCallerUser) {
		headers["X-Forwarded-Authorization"] = `Bearer ${ctx.bearerToken}`;
		headers["X-Tedix-Caller-Type"] = "mcp-edge-user";
		// The edge just validated these capability scopes. Carry them over the
		// trusted binding so apps/api can evaluate platform authority for a
		// human operator without confusing that person with a tedi identity.
		const callerScopes = ctx.callerIdentity?.scopes ?? [];
		if (callerScopes.length > 0) {
			headers["X-Tedix-Mcp-Caller-Scopes"] = callerScopes.join(" ");
		}
		// Owner-host Agent-Session verified for this Code Mode execution.
		// apps/api re-validates it against the forwarded user on every call.
		if (ctx.callerIdentity?.ownerHostSessionId) {
			headers[OWNER_HOST_SESSION_HEADER] =
				ctx.callerIdentity.ownerHostSessionId;
		} else if (
			ctx.callerIdentity?.personTerminal &&
			isTerminalUsageEndpoint(endpoint)
		)
			headers[PERSON_TERMINAL_HEADER] = "1";
	}
	if (forwardActingUser && ctx.callerIdentity?.userId) {
		headers["X-Tedix-Acting-User"] = ctx.callerIdentity.userId;
	}
	// Only a Home creation carries this provenance to the creator ledger.
	// The API rechecks active tenant membership; service scopes still apply.
	if (
		kernelActingUser &&
		ctx.callerIdentity?.userId &&
		endpoint === "workItems/create"
	)
		headers["X-Tedix-Kernel"] = "true";
	if (
		ctx.callerIdentity?.tediId &&
		(ctx.callerIdentity.authType === "tedi" ||
			ctx.callerIdentity.authType === "service")
	) {
		headers["X-Tedix-Tedi-Id"] = ctx.callerIdentity.tediId;
		// Carry the tedi's capability scopes across the MCP→API hop. A tedi's
		// Descope roles are not in its JWT, so apps/api cannot re-derive its
		// authority from the token; the edge already resolved these scopes from
		// D1 `tedis.mcp_capability_profile` (resolveTediScopes), which is the
		// platform's source of truth. Without this, a `platform_admin` tedi
		// arrives at apps/api as a bare service binding with no principal and is
		// rejected by every `isPlatformPrincipal()` gate. Spoofing is not a
		// concern: these headers only exist on the trusted Worker-to-Worker
		// binding (public ingress strips the marker — see
		// `isServiceBinding`), and the tedi never supplies them itself.
		const tediScopes = ctx.callerIdentity.scopes ?? [];
		if (tediScopes.length > 0) {
			headers["X-Tedix-Tedi-Scopes"] = tediScopes.join(" ");
		}
	}
	if (
		!headers["X-Tedix-Tedi-Scopes"] &&
		(ctx.callerIdentity?.scopes?.length ?? 0) > 0
	) {
		// Fallback delegation for callers with no other authority path at
		// apps/api: tedis get source "mcp-tool" trust and interactive users
		// get X-Forwarded-Authorization, but a machine credential (AIH M2M
		// clients present as authType "oauth" with credentialMode "aih-m2m";
		// plain m2m likewise) arrived as a bare service binding and
		// forbidden-failed every machine-fenced guard. Delegate the
		// machine-vocabulary translation of the edge-validated granular MCP
		// capability scopes (mcp:tedis.read → tedis:read); platform:admin
		// deliberately does not expand into machine authority. For callers
		// that do authenticate at the API (forwarded user auth), that plane
		// wins and this header is inert.
		// Forward the originals plus the translation: some API guards demand
		// mcp:-vocabulary machine scopes (mcp:memory.read), which the original
		// grants satisfy by exact scope matching.
		const callerScopes = ctx.callerIdentity?.scopes ?? [];
		const machineScopes = delegatedMachineScopes(callerScopes);
		if (machineScopes.length > 0) {
			headers["X-Tedix-Tedi-Scopes"] = [
				...new Set([...callerScopes, ...machineScopes]),
			].join(" ");
		}
	}
	if (
		ctx.callerIdentity?.authType === "external_agent" &&
		ctx.callerIdentity.externalAgentPrincipalId &&
		ctx.callerIdentity.externalAgentSessionId &&
		ctx.callerIdentity.externalAgentClientRecordId
	) {
		headers["X-Tedix-Caller-Type"] = "mcp-edge-external-agent";
		headers["X-Tedix-External-Agent-Principal-Id"] =
			ctx.callerIdentity.externalAgentPrincipalId;
		headers["X-Tedix-External-Agent-Session-Id"] =
			ctx.callerIdentity.externalAgentSessionId;
		headers["X-Tedix-External-Agent-Client-Record-Id"] =
			ctx.callerIdentity.externalAgentClientRecordId;
		if (
			ctx.callerIdentity.clientId &&
			ctx.callerIdentity.externalAgentMcpServerId
		) {
			headers["X-Tedix-External-Agent-OAuth-Client-Id"] =
				ctx.callerIdentity.clientId;
			headers["X-Tedix-External-Agent-Mcp-Server-Id"] =
				ctx.callerIdentity.externalAgentMcpServerId;
		}
	}
	if (verifiedCredentialTediActor) {
		// Authentication established this actor before aggregate routing. The
		// selected namespace was checked only for equality and cannot mint it.
		headers["X-Tedix-Tedi-Id"] = verifiedCredentialTediActor;
	}
	if (
		endpoint === "workInteractions/respond" &&
		ctx.callerIdentity?.authType === "service" &&
		ctx.callerIdentity.kernel &&
		ctx.callerIdentity.approvedWorkResponderUserId
	) {
		headers["X-Tedix-Approved-Work-Responder"] =
			ctx.callerIdentity.approvedWorkResponderUserId;
	}
	if (
		ctx.callerIdentity?.authType === "service" &&
		ctx.callerIdentity.kernel &&
		ctx.callerIdentity.approvedFactoryRequestId
	)
		headers["X-Tedix-Approved-Factory-Request"] =
			ctx.callerIdentity.approvedFactoryRequestId;
	// Operator provenance for skill-run admission.
	// When a human OAuth caller invokes an RPC tool through the gateway,
	// apps/api sees only the service binding — the person vanishes. Forward
	// the end-user id on the trusted hop so admission paths (run_skill_workflow)
	// can record who started the run. Same spoofing argument as the tedi
	// headers above: this header only exists Worker-to-Worker.
	if (ctx.callerIdentity?.authType === "oauth" && ctx.callerIdentity.userId) {
		headers["X-Tedix-End-User-Id"] = ctx.callerIdentity.userId;
	}
	// Pass org context for scoped API calls. Platform operators may explicitly
	// address another tenant; all other callers stay pinned to their served app.
	const orgId = resolveRpcOrganizationId(
		ctx.callerIdentity,
		ctx.app?.organizationId,
		params,
	);
	if (orgId) {
		headers["X-Tedix-Org-Id"] = orgId;
	}
	if (ctx.app?.id) {
		headers["X-Tedix-Mcp-App-Id"] = ctx.app.id;
	}
	if (ctx.app?.slug) {
		headers["X-Tedix-Mcp-App-Slug"] = ctx.app.slug;
	}
	if (ctx.app?.organizationId) {
		headers["X-Tedix-Mcp-App-Org-Id"] = ctx.app.organizationId;
	}
	// Forward skill workflow run identity so the API layer can default
	// `source` URIs on memory writes (skill://runs/{runId}) and cascade
	// cleanup on revoke. Skill-runner sets these on inbound requests;
	// they ride along the entire skill-runtime → mcp → api chain.
	if (ctx.callerIdentity?.skillRunId) {
		headers["X-Tedix-Skill-Run-Id"] = ctx.callerIdentity.skillRunId;
	}
	if (ctx.callerIdentity?.skillId) {
		headers["X-Tedix-Skill-Id"] = ctx.callerIdentity.skillId;
	}
	// The Home run a delegated tedi works for, from its token: a tool can
	// default to answering in that run's conversation.
	if (ctx.callerIdentity?.tediId && ctx.callerIdentity.requestRootRunId) {
		headers["X-Tedix-Home-Run-Id"] = ctx.callerIdentity.requestRootRunId;
	}
	// Work activity must use the viewer of the signed dispatch. Trace metadata
	// can name a run for observability but does not authenticate its viewer.
	if (
		endpoint === "workItems/listActivity" &&
		ctx.callerIdentity?.credentialMode === "delegated-mcp" &&
		ctx.callerIdentity.requestRunId &&
		ctx.callerIdentity.requestWorkItemId
	) {
		headers["X-Tedix-Request-Run-Id"] = ctx.callerIdentity.requestRunId;
		headers["X-Tedix-Request-Work-Item-Id"] =
			ctx.callerIdentity.requestWorkItemId;
	}
	// Work reads verify the sender; memory and blueprint decisions use the
	// proof's presence to reject the chat tool path. A decision keeps the chat
	// it was written in as its origin.
	const workspaceViewer = metaString(
		ctx.requestMeta,
		WORKSPACE_VIEWER_META_KEY,
	);
	if (
		ctx.callerIdentity?.tediId &&
		workspaceViewer &&
		/^(?:workItems\/|memoryGraph\/|memoryEntities\/|knowledge\/|rationaleRecords\/|osWorkspaces\/collaboration\/)/.test(
			endpoint,
		)
	)
		headers[WORKSPACE_VIEWER_HEADER] = workspaceViewer;
	// Tedix-private x-mcp-header: config-declared custom headers (rpc/rest).
	applyMcpCustomHeaders(headers, config, params);
	applyWorkflowExecutionHeaders(headers, ctx.callerIdentity, {
		includeTedixProvenance: true,
	});
	// An approved Home write: governance verified the receipt for exactly
	// this tool and these arguments. Delegate only the scopes this tool
	// requires, for this one request; apps/api still runs its guard and
	// tenant and member checks.
	if (
		ctx.callerIdentity?.authType === "service" &&
		ctx.callerIdentity.kernel === true &&
		ctx.callerIdentity.homeApprovedCall === true
	) {
		if (ctx.callerIdentity.approvedHomeAgentPrincipalId) {
			headers["X-Tedix-Kernel"] = "true";
			headers["X-Tedix-Actor-Type"] = "external_agent";
			headers["X-Tedix-Actor-Id"] =
				ctx.callerIdentity.approvedHomeAgentPrincipalId;
		}
		if (ctx.callerIdentity.approvedToolUserId) {
			headers["X-Tedix-Approved-Tool-User"] =
				ctx.callerIdentity.approvedToolUserId;
		}
		let approvedScopes = homeApprovedToolScopes(
			ctx.toolId,
			config,
			transport,
			ctx.appMetadata?.mcpConfig as Record<string, unknown> | undefined,
			params,
			ctx.readOnlyHint,
		);
		const route =
			transport === "rpc" ? CONTRACT_MCP_ROUTES.get(endpoint) : undefined;
		// Home approval can be granted by a member with os:approve or by
		// policy. An ordinary receipt cannot confer an administrative scope.
		const adminScope = route?.approvedMachineScopes?.find((scope) =>
			scope.endsWith(".admin"),
		);
		if (
			adminScope &&
			!ctx.callerIdentity.approvedToolUserId &&
			!ctx.callerIdentity.scopes?.some(
				(scope) =>
					scope === adminScope ||
					(adminScope === "mcp:memory.admin" && scope === "platform:admin") ||
					scope === "*",
			)
		)
			approvedScopes = [];
		if (
			transport === "rpc" &&
			(ctx.callerIdentity.approvedToolUserId ||
				route?.approvedMachineScopes !== undefined)
		)
			headers["X-Tedix-Tedi-Scopes"] = approvedScopes.join(" ");
		else if (approvedScopes.length > 0)
			headers["X-Tedix-Tedi-Scopes"] = [
				...new Set([
					...(headers["X-Tedix-Tedi-Scopes"]?.split(/\s+/).filter(Boolean) ??
						[]),
					...approvedScopes,
				]),
			].join(" ");
	}

	return { headers, orgId };
}
