import { gateDecisionMetadata } from "./gate-decision";
import { gatewayAuthError } from "../gateway-auth-error";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { connectedProviderId } from "@tedix/mcp-shared/auth/tool-scopes";
import { reviewedConnectedCallEffect } from "./connected-call-effect";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { tediToolCeilingDenial } from "../tedi-tool-ceiling";
import { delegatedWorkToolDenied } from "@tedix/auth/delegated-mcp-token";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ToolAuthShape } from "@tedix/mcp-shared/auth/tool-auth-shape";
import { resolveMcpToolRequiredScopes } from "@tedix/mcp-shared/auth/tool-scopes";
import type { ServerContext } from "./server-context";
import {
	isNativeCatalogTool,
	NATIVE_CATALOG_REQUIRED_SCOPES,
} from "./native-catalog-tools";
import {
	insufficientScopeChallenge,
	isGrantablePermissionScope,
	MCP_WWW_AUTHENTICATE_META_KEY,
} from "./scope-challenge";

export class CodeModeAuthorizationError extends Error {
	readonly requiredScopes: string[];
	readonly missingScopes: string[];
	readonly failure: ReturnType<typeof gatewayAuthError>;

	constructor(params: {
		toolId: string;
		requiredScopes: string[];
		missingScopes: string[];
		authenticated: boolean;
		error?: "delegated_work_tool_denied";
	}) {
		const scopeList = params.requiredScopes.join(", ");
		const message = params.authenticated
			? `Insufficient scope for Code Mode inner tool "${params.toolId}". Required scopes: ${scopeList}. Missing scopes: ${params.missingScopes.join(", ")}.`
			: `Authentication required for Code Mode inner tool "${params.toolId}". Required scopes: ${scopeList}.`;
		super(message);
		this.name = "CodeModeAuthorizationError";
		this.requiredScopes = params.requiredScopes;
		this.missingScopes = params.missingScopes;
		this.failure = gatewayAuthError(
			{
				error:
					params.error ??
					(params.authenticated
						? "insufficient_scope"
						: "authentication_required"),
				message,
				required_scopes: params.requiredScopes,
				missing_scopes: params.missingScopes,
			},
			params.authenticated ? 403 : 401,
		);
	}
}

export function resolveCodeModeInnerToolScopes(
	tool: ToolAuthShape,
	namespace: string,
	mcpConfig: Record<string, unknown> | undefined,
	toolCall?: { arguments: unknown },
	verifiedBoundedCall?: boolean,
): string[] {
	// The built-in catalog pair declares its scope in code; gateway config cannot change it.
	if (isNativeCatalogTool(tool as ToolAuthShape & { id?: string }))
		return [...NATIVE_CATALOG_REQUIRED_SCOPES];
	const effect =
		tool.config?.transport === "mcp"
			? reviewedConnectedCallEffect({
					providerId: connectedProviderId(tool),
					toolName:
						typeof tool.config.mcpToolName === "string"
							? tool.config.mcpToolName
							: undefined,
					args: isRecord(toolCall?.arguments) ? toolCall.arguments : undefined,
				})
			: undefined;
	const effectTool: ToolAuthShape = effect
		? {
				...tool,
				annotations: {
					...tool.annotations,
					destructiveHint: false,
					readOnlyHint: effect === "read",
				},
				writeCapability: effect === "read" ? "read" : "write",
				config: { ...tool.config, connectionReadOnly: effect === "read" },
			}
		: tool;
	return resolveMcpToolRequiredScopes(effectTool, namespace, mcpConfig, {
		fallbackOnAuthenticatedAuthMode: true,
		toolCall,
		verifiedBoundedCall,
	});
}

function missingCodeModeScopes(
	grantedScopes: string[],
	requiredScopes: string[],
): string[] {
	if (requiredScopes.length === 0) return [];
	return requiredScopes.filter((scope) => !hasScope(grantedScopes, scope));
}

export type McpToolScopeDecision =
	| { authorized: true }
	| {
			authorized: false;
			requiredScopes: string[];
			missingScopes: string[];
			authenticated: boolean;
			error?: "delegated_work_tool_denied";
	  };

/**
 * Code Mode outer tools and the native catalog pair stay reachable under every
 * grant tool profile so a profiled client can still discover, describe and
 * invoke the profile it was granted.
 */
const GRANT_PROFILE_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
	"code",
	"get_info",
	"get_profile",
]);

/**
 * Resolve whether the caller may invoke `tool` (in `namespace`) under the MCP
 * scope model. This is the single seam reused by both the Code Mode inner-tool
 * gate (`assertCodeModeInnerToolAuthorized`) and the native `tools/call`
 * dispatch gate for code-built home-surface tools (tool-registration.ts), so
 * the two paths can never drift. A trusted service-binding caller bypasses; an
 * empty required-scope set is open. Platform authority never substitutes for a
 * resource capability.
 */
export function evaluateMcpToolScopeAuthorization(
	serverCtx: Pick<ServerContext, "appMetadata" | "callerIdentity">,
	tool: ToolAuthShape,
	namespace: string,
	options: {
		requiredScopes?: readonly string[];
		toolCall?: { arguments: unknown };
		verifiedBoundedCall?: boolean;
	} = {},
): McpToolScopeDecision {
	if (
		tediToolCeilingDenial(
			serverCtx.callerIdentity?.mcpEndpoints,
			typeof tool.config?.transport === "string"
				? tool.config.transport
				: "rpc",
			tool.config?.endpoint,
		)
	)
		return {
			authorized: false,
			requiredScopes: ["configured-endpoint"],
			missingScopes: ["configured-endpoint"],
			authenticated: !!serverCtx.callerIdentity,
		};
	if (
		serverCtx.callerIdentity?.credentialMode === "delegated-mcp" &&
		delegatedWorkToolDenied(
			serverCtx.callerIdentity?.scopes,
			tool.toolId,
			namespace,
			tool.config,
			tool.toolTypeId,
		)
	) {
		return {
			authorized: false,
			requiredScopes: ["mcp:work.write"],
			missingScopes: ["mcp:work.write"],
			authenticated: true,
			error: "delegated_work_tool_denied",
		};
	}
	const grantToolProfile = serverCtx.callerIdentity?.allowedTools;
	if (
		grantToolProfile != null &&
		!GRANT_PROFILE_EXEMPT_TOOLS.has(tool.toolId) &&
		!isNativeCatalogTool(tool as ToolAuthShape & { id?: string }) &&
		!grantToolProfile.includes(tool.toolId)
	) {
		return {
			authorized: false,
			requiredScopes: ["grant-tool-profile"],
			missingScopes: ["grant-tool-profile"],
			authenticated: true,
		};
	}
	const mcpConfig = serverCtx.appMetadata?.mcpConfig as
		| Record<string, unknown>
		| undefined;
	const requiredScopes = options.requiredScopes
		? [...new Set(options.requiredScopes)]
		: resolveCodeModeInnerToolScopes(
				tool,
				namespace,
				mcpConfig,
				options.toolCall,
				options.verifiedBoundedCall,
			);
	if (requiredScopes.length === 0) return { authorized: true };

	const callerIdentity = serverCtx.callerIdentity;
	if (callerIdentity?.authType === "service") return { authorized: true };

	const grantedScopes = callerIdentity?.scopes ?? [];
	const missingScopes = missingCodeModeScopes(grantedScopes, requiredScopes);
	if (missingScopes.length === 0) return { authorized: true };

	return {
		authorized: false,
		requiredScopes,
		missingScopes,
		authenticated: !!callerIdentity,
	};
}

/**
 * Dispatch-time guard for code-built MCP tools that are not present in the D1
 * tool inventory seen by the request-level edge gate. Callers must declare the
 * capability explicitly. Omitting it is a server configuration error; an empty
 * array is not an escape hatch and never pressures an operator to grant a
 * platform credential.
 */
export function enforceMcpToolScopeAuthorization(
	serverCtx: Pick<ServerContext, "appMetadata" | "callerIdentity">,
	tool: ToolAuthShape,
	namespace: string,
	requiredScopes?: readonly string[],
): CallToolResult | null {
	if (!requiredScopes || requiredScopes.length === 0) {
		const failure = gatewayAuthError(
			{
				error: "scope_mapping_missing",
				message: `"${tool.toolId}" has no declared capability.`,
			},
			403,
		);
		return {
			content: [
				{
					type: "text",
					text: `${failure.message} ${failure.hint}`,
				},
			],
			isError: true,
			structuredContent: {
				...failure,
				toolId: tool.toolId,
			},
			_meta: {
				"com.tedix/security": gateDecisionMetadata(
					"tool_scope",
					"deny",
					"scope_mapping_missing",
				),
			},
		};
	}
	const declaredScopes = requiredScopes;
	const decision = evaluateMcpToolScopeAuthorization(
		serverCtx,
		tool,
		namespace,
		{ requiredScopes: declaredScopes },
	);
	if (decision.authorized) return null;

	const grantableMissing = decision.missingScopes.filter(
		isGrantablePermissionScope,
	);
	const failure = gatewayAuthError(
		{
			error:
				decision.error ??
				(decision.authenticated
					? "insufficient_scope"
					: "authentication_required"),
			message: `Access to "${tool.toolId}" requires ${decision.requiredScopes.join(", ")}. Missing scopes: ${decision.missingScopes.join(", ")}.`,
			required_scopes: decision.requiredScopes,
			missing_scopes: decision.missingScopes,
		},
		decision.authenticated ? 403 : 401,
	);

	return {
		content: [
			{
				type: "text",
				text: `${failure.message} ${failure.hint}`,
			},
		],
		isError: true,
		structuredContent: failure,
		_meta: {
			"com.tedix/error": "insufficient_scope",
			"com.tedix/security": gateDecisionMetadata(
				"tool_scope",
				"deny",
				"insufficient_scope",
			),
			// SEP-2350: a Code Mode / aggregate scope denial was previously
			// machine-unreadable — only the vendor `com.tedix/error` marker and prose
			// text. Emit the standard challenge so a client can parse the RFC 6750
			// `scope` parameter and drive scope-union step-up, exactly as it can from
			// the HTTP 401/403 paths in `index.ts`. The `scope` list names the scopes
			// already held plus the missing ones because clients that re-authorize
			// replace their grant (Cloudflare `src/scope-challenge.ts`).
			//
			// `resource_metadata` is deliberately omitted: it needs the request
			// hostname, which this pure authorization helper does not receive, and a
			// client that needs it discovers it from the transport-level 401.
			// Internal gate labels (`configured-endpoint`) are not grantable
			// permissions, so a denial naming only those gets no challenge.
			...(grantableMissing.length > 0 && !decision.error
				? {
						[MCP_WWW_AUTHENTICATE_META_KEY]: [
							insufficientScopeChallenge({
								heldScopes: serverCtx.callerIdentity?.scopes ?? [],
								missingScopes: grantableMissing,
								errorDescription: "Additional Tedix access is required.",
							}),
						],
					}
				: {}),
		},
	};
}

export function assertCodeModeInnerToolAuthorized(
	serverCtx: Pick<ServerContext, "appMetadata" | "callerIdentity">,
	tool: ToolAuthShape,
	namespace: string,
	callArguments?: unknown,
	verifiedBoundedCall?: boolean,
): void {
	const decision = evaluateMcpToolScopeAuthorization(
		serverCtx,
		tool,
		namespace,
		{ toolCall: { arguments: callArguments }, verifiedBoundedCall },
	);
	if (decision.authorized) return;

	throw new CodeModeAuthorizationError({
		...decision,
		toolId: tool.toolId,
	});
}
