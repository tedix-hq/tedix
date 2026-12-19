import { TokenValidationError } from "@tedix/auth/jwt-errors";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { isTrustedBrowserBridge } from "./auth-token";
import { createMcpLogger } from "./log";
import { upstreamUnavailableResponse } from "./upstream";

const authLog = createMcpLogger("mcp.auth.jwt");

export function authChallengeResponse(
	hostname: string,
	error: "invalid_request" | "invalid_token",
	message: string,
	description?: string,
	authReason?: "token_expired",
): Response {
	return new Response(JSON.stringify({ error, message }), {
		status: 401,
		headers: {
			"Content-Type": "application/json",
			...(authReason ? { "X-Tedix-Auth-Reason": authReason } : {}),
			"WWW-Authenticate": buildWwwAuthenticate(hostname, error, description),
		},
	});
}

// These hints are untrusted. Log only fixed client labels, never raw headers.
function jwtFailureClient(headers: Headers): string {
	if (isTrustedBrowserBridge(headers)) return "browser-bridge";
	const component = headers.get("x-tedix-component");
	switch (component) {
		case "cli":
		case "supervisor":
		case "dispatcher":
		case "runner-heartbeat":
		case "runner-steps":
		case "runner-report":
		case "machine-tools":
		case "lane":
			return component;
	}
	if (component && /^hook:[a-z-]{1,60}$/.test(component)) return "cli-hook";
	const product = headers.get("user-agent")?.split(/[ /]/, 1)[0]?.toLowerCase();
	switch (product) {
		case "claude":
		case "claude-code":
		case "chatgpt":
		case "codex":
		case "cursor":
		case "opencode":
		case "bun":
			return product;
		default:
			return "unknown";
	}
}

function jwtFailureReason(error: unknown): string {
	if (!(error instanceof TokenValidationError)) return "unknown";
	if (error.code === "TOKEN_EXPIRED") return "expired";
	if (error.code === "SIGNATURE_INVALID") return "signature";
	if (error.code === "KEYS_UNAVAILABLE") return "keys_unavailable";
	const cause = error.cause;
	const claim =
		cause && typeof cause === "object" && "claim" in cause
			? cause.claim
			: undefined;
	if (claim === "aud" || /audience|"aud" claim/i.test(error.message))
		return "audience";
	if (claim === "iss" || /issuer|"iss" claim/i.test(error.message))
		return "issuer";
	if (cause instanceof Error && /^(JWTInvalid|JWSInvalid)$/.test(cause.name))
		return "malformed";
	return "unknown";
}

/** Log a rejected identity-provider JWT and answer with its OAuth challenge. */
export function jwtValidationFailureResponse(
	request: Request,
	hostname: string,
	error: unknown,
	requiredScopes?: string[],
): Response {
	const message =
		error instanceof Error ? error.message : "Token validation failed";
	const cliVersion = request.headers.get("x-tedix-cli-version");
	authLog.warn("JWT validation failed", {
		event: "jwt.validation_failed",
		outcome: "denied",
		reason: jwtFailureReason(error),
		client: jwtFailureClient(request.headers),
		...(cliVersion &&
		/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:\+[a-f0-9]{9,12})?$/.test(cliVersion)
			? { cliVersion }
			: {}),
		...(requiredScopes ? { requiredScopes } : {}),
	});

	// The token was never judged: answer retryable, not "sign in again".
	if (
		error instanceof TokenValidationError &&
		error.code === "KEYS_UNAVAILABLE"
	)
		return upstreamUnavailableResponse();

	const isScopeError =
		error instanceof TokenValidationError &&
		error.code === "CLAIM_VALIDATION_FAILED" &&
		message.toLowerCase().includes("scope");
	if (isScopeError && requiredScopes) {
		return new Response(
			JSON.stringify({
				error: "insufficient_scope",
				required_scopes: requiredScopes,
			}),
			{
				status: 403,
				headers: {
					"Content-Type": "application/json",
					// SEP-2350: machine-readable scope challenge, not just prose.
					"WWW-Authenticate": buildWwwAuthenticate(
						hostname,
						"insufficient_scope",
						`Missing required scopes: ${requiredScopes.join(" ")}`,
						requiredScopes,
					),
				},
			},
		);
	}

	return authChallengeResponse(
		hostname,
		"invalid_token",
		message,
		message,
		error instanceof TokenValidationError && error.code === "TOKEN_EXPIRED"
			? "token_expired"
			: undefined,
	);
}
