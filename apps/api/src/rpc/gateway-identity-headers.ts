import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import type { BaseContext } from "./context";
import { createError, ErrorCodes } from "./orpc";

/**
 * Copy the MCP gateway's end-user and scope headers onto the context. Call
 * only after the request is known to come over the trusted service binding.
 * The end user is the Descope id of the HUMAN whose OAuth session made the
 * gateway call (95dff537): provenance, never `context.user`. The scopes are
 * the capability scopes the gateway resolved for the call.
 */
export function readGatewayIdentityHeaders(context: BaseContext): void {
	if (!context.gatewayEndUserId) {
		const endUser = context.headers.get("X-Tedix-End-User-Id");
		if (endUser && /^[A-Za-z0-9_-]{4,128}$/.test(endUser)) {
			context.gatewayEndUserId = endUser;
		}
	}
	if (!context.tediScopes) {
		const tediScopesHeader = context.headers.get("X-Tedix-Tedi-Scopes");
		if (tediScopesHeader) {
			context.tediScopes = tediScopesHeader.split(/\s+/).filter(Boolean);
		}
	}
}

/**
 * Copy the MCP gateway's machine identity onto a service-binding context: the
 * end-user and scope headers, the verified external-agent principal, session
 * and client record, and the declared-tool authorization. withServiceAuth
 * leaves all of these unread; call this only after the request is known to
 * arrive over the trusted service binding.
 */
export function readGatewayAgentIdentityHeaders(context: BaseContext): void {
	if (!isServiceBinding(context.headers)) return;
	readGatewayIdentityHeaders(context);
	if (
		context.headers.get("X-Tedix-Caller-Type") === "mcp-edge-external-agent"
	) {
		const principalId = context.headers.get(
			"X-Tedix-External-Agent-Principal-Id",
		);
		const sessionId = context.headers.get("X-Tedix-External-Agent-Session-Id");
		const clientRecordId = context.headers.get(
			"X-Tedix-External-Agent-Client-Record-Id",
		);
		const uuid =
			/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
		if (
			!principalId ||
			!sessionId ||
			!clientRecordId ||
			!uuid.test(principalId) ||
			!uuid.test(sessionId) ||
			clientRecordId.length > 300 ||
			!/^[A-Za-z0-9._:-]+$/.test(clientRecordId)
		) {
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"Malformed external-agent service-binding identity",
			);
		}
		context.externalAgentPrincipalId = principalId;
		context.externalAgentSessionId = sessionId;
		context.externalAgentClientRecordId = clientRecordId;
	}
	context.serviceBindingAuthorization = resolveMcpServiceBindingAuthorization(
		context.headers,
		context,
	);
}

export function resolveMcpServiceBindingAuthorization(
	headers: Headers,
	context: Pick<
		BaseContext,
		"externalAgentPrincipalId" | "tediId" | "tediScopes"
	>,
): BaseContext["serviceBindingAuthorization"] {
	const toolId = headers.get("X-Tedix-Mcp-Tool-Id");
	if (!toolId || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(toolId)) {
		return undefined;
	}
	// apps/mcp has already authenticated the Worker-to-Worker transport and
	// resolved the declared tool before stamping this header. A skill-runtime
	// bridge carries the tedi identity but deliberately does not carry a
	// bearer-token-derived scope list; requiring that optional list here made
	// every declared MCP tool fail at the API hop. The identity is still required
	// so a bare service binding cannot turn an arbitrary header into authority.
	const hasTediAuthority = Boolean(context.tediId);
	if (!hasTediAuthority && !context.externalAgentPrincipalId) return undefined;
	return { source: "mcp-tool", toolId };
}
