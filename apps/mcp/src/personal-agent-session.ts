import {
	PersonalAgentAttributionSchema,
	POPPY_SCOPES,
	UNIDENTIFIED_VISITOR,
	type PersonalAgentVisitor,
	type PoppyScope,
} from "@tedix/api-contract/schemas/personal-agent-session";
import type { PoppyOperationPrincipal } from "@tedix/api-contract/schemas/personal-agent-operation";
import { isPersonalAgentAccessToken } from "@tedix/auth/personal-agent-issuer";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { getApiClient } from "./lib/api-client";

export function poppyAccessToken(headers: Headers): string | undefined {
	const authorization = headers.get("Authorization");
	if (authorization === null) return;
	const token = authorization.match(/^Bearer ([^\s]+)$/i)?.[1];
	if (!token || !isPersonalAgentAccessToken(token)) return;
	// An oversized issuer token still needs to fail the protocol check.
	return token.length <= 16384 ? token : "";
}

export function poppyAccessError(
	error: "invalid_token" | "insufficient_scope",
	scope?: PoppyScope,
	/** Set only for the MCP server itself, whose challenges name its metadata. */
	mcpHostname?: string,
) {
	const challenge = mcpHostname
		? buildWwwAuthenticate(mcpHostname, error, undefined, scope)
		: `Bearer error="${error}"${scope ? `, scope="${scope}"` : ""}`;
	return Response.json(
		scope
			? { error, required_scopes: [scope], missing_scopes: [scope] }
			: { error },
		{
			status: error === "invalid_token" ? 401 : 403,
			headers: { "Cache-Control": "no-store", "WWW-Authenticate": challenge },
		},
	);
}

/** Session identity never becomes x-tedix-auth-* headers or an OAuth principal. */
export async function checkSignedOutPersonalAgentSession(input: {
	request: Request;
	appId: string;
	organizationId: string;
	env: CloudflareEnv;
	onVerified?: (visitor: PersonalAgentVisitor) => void;
	onVerifiedClientId?: (clientId: string) => void;
	/** Called when this organization performs some tools only with an approval. */
	onOperationTools?: (
		tools: readonly string[],
		principal: PoppyOperationPrincipal | undefined,
	) => void;
}): Promise<Response | null> {
	const { request, env, appId, organizationId } = input;
	const { hostname } = new URL(request.url);
	const client = getApiClient({
		serviceFetch: env.API_SERVICE,
		orgId: organizationId,
	});
	const sessionToken = request.headers.get("Poppy-Session");
	const version = request.headers.get("Poppy-Version");
	const accessToken = poppyAccessToken(request.headers);
	const result = await client.osTenant.personalAgentSession({
		organizationId,
		appId,
		url: request.url,
		method: request.method,
		// Oversized credentials fail the protocol check, not RPC input validation.
		sessionToken:
			sessionToken && sessionToken.length > 16384 ? null : sessionToken,
		version: version && version.length > 32 ? null : version,
		...(accessToken !== undefined ? { accessToken } : {}),
	});
	if (result.status === "accepted") {
		input.onVerified?.(PersonalAgentAttributionSchema.parse(result.identity));
		input.onVerifiedClientId?.(result.identity.clientId);
		if (result.operationTools?.length)
			input.onOperationTools?.(result.operationTools, {
				...PersonalAgentAttributionSchema.parse(result.identity),
				userId: result.identity.userId,
				...(result.accountSubject
					? { accountSubject: result.accountSubject }
					: {}),
			});
		return null;
	}
	if (result.status === "unidentified") {
		input.onVerified?.(UNIDENTIFIED_VISITOR);
		if (result.operationTools?.length)
			input.onOperationTools?.(result.operationTools, undefined);
		return null;
	}
	if (result.status === "not_configured")
		return accessToken === undefined
			? null
			: poppyAccessError("invalid_token", undefined, hostname);
	if (result.verifiedClientId)
		input.onVerifiedClientId?.(result.verifiedClientId);
	if (result.status === "invalid_token")
		return poppyAccessError(result.status, undefined, hostname);
	if (result.status === "insufficient_scope")
		return poppyAccessError(result.status, POPPY_SCOPES.mcp, hostname);
	// Without a token or any Poppy header this is an ordinary MCP client, not an
	// agent with a protocol error. RFC 6750 omits the error code in that case.
	if (
		result.status === "version_unsupported" &&
		sessionToken === null &&
		version === null &&
		accessToken === undefined
	)
		return Response.json(
			{
				error: "unauthorized",
				message:
					"Send a Poppy Session, or sign in with the server named in the WWW-Authenticate header.",
			},
			{
				status: 401,
				headers: {
					"Cache-Control": "no-store",
					"WWW-Authenticate": buildWwwAuthenticate(hostname),
				},
			},
		);
	return Response.json(
		{ error: result.status },
		{
			status: result.status === "rate_limited" ? 429 : 400,
			headers: {
				"Cache-Control": "no-store",
				...(result.status === "rate_limited" ? { "Retry-After": "60" } : {}),
			},
		},
	);
}
