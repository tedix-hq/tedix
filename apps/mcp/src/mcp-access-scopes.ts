import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { readBoundedJson } from "@tedix/mcp-shared/transport-body";
import { gatewayAuthError } from "./gateway-auth-error";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import { createMcpLogger } from "./log";
import {
	extractPolicyRequiredScopes,
	extractRequiredScopes,
	shouldEnforceMcpToolScopes,
} from "./mcp-tool-scopes";
import {
	clientReadsToolScopeChallenge,
	insufficientScopeChallenge,
	MCP_WWW_AUTHENTICATE_META_KEY,
	scopeChallengeScopeList,
} from "./mcp/scope-challenge";
import type { AppTool } from "./mcp/server-context";
import type { ResolvedApp } from "./resolution-types";

const log = createMcpLogger("mcp.router");

export async function enforceMcpAccessScopes({
	request,
	hostname,
	resolvedApp,
	tools,
	env,
	multiOrgSelection,
	isDev,
}: {
	request: Request;
	hostname: string;
	resolvedApp: ResolvedApp;
	tools: AppTool[];
	env: CloudflareEnv;
	multiOrgSelection?: MultiOrgMcpSelection | null;
	isDev: boolean;
}): Promise<{
	response: Response;
	reason: "authentication_required" | "insufficient_scope";
} | null> {
	const mcpConfig = resolvedApp.metadata?.mcpConfig;
	const enforcePolicies = mcpConfig?.enforcePolicies === true;
	const toolScopes = mcpConfig?.toolScopes;
	if (
		!toolScopes &&
		!enforcePolicies &&
		// Stored rows only: the built-in pair has its own dispatch-time gate.
		!resolvedApp.tools.some((tool) => tool.authRequired)
	) {
		return null;
	}

	let requiredScopes = enforcePolicies
		? await extractPolicyRequiredScopes(request, mcpConfig)
		: await extractRequiredScopes(request, toolScopes, tools, mcpConfig);
	if (
		!enforcePolicies &&
		requiredScopes?.length === 2 &&
		requiredScopes.includes("connections.execute") &&
		requiredScopes.includes("connections.admin")
	) {
		const { isTenantPolicyEdgeAdmission } =
			await import("./mcp/tenant-edge-policy");
		if (
			await isTenantPolicyEdgeAdmission({
				request,
				app: resolvedApp,
				env,
				multiOrgSelection,
				toolScopes,
			})
		)
			requiredScopes = ["connections.execute"];
	}
	if (!requiredScopes?.length) return null;

	const authType = request.headers.get("x-tedix-auth-type");
	if (!authType) {
		// The stateless transport cannot validate a session that negotiated
		// a tool-result challenge. First authorization uses HTTP 401.
		const challengeScopes =
			mcpConfig?.authMode === "hybrid"
				? scopeChallengeScopeList([], requiredScopes)
				: requiredScopes;
		return {
			response: new Response(
				JSON.stringify({
					error: "authentication_required",
					required_scopes: challengeScopes,
					message: "This tool requires authentication.",
				}),
				{
					status: 401,
					headers: {
						"Content-Type": "application/json",
						// SEP-2350: advertise the scopes this call needs so the
						// client can request them on first authorization instead of
						// discovering the gap one denial at a time.
						"WWW-Authenticate": buildWwwAuthenticate(
							hostname,
							undefined,
							undefined,
							challengeScopes,
						),
					},
				},
			),
			reason: "authentication_required",
		};
	}
	if (!shouldEnforceMcpToolScopes(authType)) {
		if (authType === "service" && isDev) {
			log.info("Service binding accessing scope-restricted tool", {
				event: "router.service_scope_restricted_tool",
				authType: "service",
				requiredScopes,
			});
		}
		return null;
	}

	const tokenScopes = (request.headers.get("x-tedix-auth-scopes") ?? "")
		.split(" ")
		.filter(Boolean);
	const missingScopes = requiredScopes.filter(
		(scope) => !hasScope(tokenScopes, scope),
	);
	if (!missingScopes.length) return null;

	// Clients that replace their grant on re-authorization need the held
	// scopes alongside the missing ones. Agents that cannot step up need
	// the permission in plain words.
	const challenge = insufficientScopeChallenge({
		hostname,
		heldScopes: tokenScopes,
		missingScopes,
		errorDescription: `Missing scopes: ${missingScopes.join(" ")}`,
	});
	const failure = gatewayAuthError(
		{
			error: "insufficient_scope",
			required_scopes: requiredScopes,
			missing_scopes: missingScopes,
		},
		403,
	);
	// Codex and ChatGPT cannot use the HTTP 403 step-up — it fails
	// their tool call — so they read the same challenge from the
	// tool result's `_meta` instead (Cloudflare src/clients.ts).
	if (
		clientReadsToolScopeChallenge(request.headers.get("x-tedix-auth-client-id"))
	) {
		let rpcId: string | number | null = null;
		try {
			const body = (await readBoundedJson(request)) as {
				id?: string | number;
			};
			rpcId = body?.id ?? null;
		} catch {
			/* not JSON-RPC */
		}
		return {
			response: new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: rpcId,
					result: {
						content: [
							{
								type: "text",
								text: `${failure.message} ${failure.hint}`,
							},
						],
						structuredContent: failure,
						_meta: {
							[MCP_WWW_AUTHENTICATE_META_KEY]: [challenge],
						},
						isError: true,
					},
				}),
				{
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"WWW-Authenticate": challenge,
					},
				},
			),
			reason: "insufficient_scope",
		};
	}
	return {
		response: new Response(JSON.stringify(failure), {
			status: 403,
			headers: {
				"Content-Type": "application/json",
				"WWW-Authenticate": challenge,
			},
		}),
		reason: "insufficient_scope",
	};
}
