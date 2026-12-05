import {
	PersonalAgentAttributionSchema,
	POPPY_SCOPES,
	UNIDENTIFIED_VISITOR,
	type PersonalAgentVisitor,
	type PoppyScope,
} from "@tedix/api-contract/schemas/personal-agent-session";
import { isPersonalAgentAccessToken } from "@tedix/auth/personal-agent-issuer";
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
) {
	const challenge = `Bearer error="${error}"${scope ? `, scope="${scope}"` : ""}`;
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
}): Promise<Response | null> {
	const { request, env, appId, organizationId } = input;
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
		return null;
	}
	if (result.status === "unidentified") {
		input.onVerified?.(UNIDENTIFIED_VISITOR);
		return null;
	}
	if (result.status === "not_configured")
		return accessToken === undefined ? null : poppyAccessError("invalid_token");
	if (result.verifiedClientId)
		input.onVerifiedClientId?.(result.verifiedClientId);
	if (result.status === "invalid_token") return poppyAccessError(result.status);
	if (result.status === "insufficient_scope")
		return poppyAccessError(result.status, POPPY_SCOPES.mcp);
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
