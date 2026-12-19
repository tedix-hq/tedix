/**
 * @tedix/auth - JWT Validation
 *
 * SDK-native validation via Descope's validateSession(), including AIH
 * MCP-server issuer support (node-sdk 2.5.0+). Tedix fetches and caches the
 * signing keys itself and hands the SDK one static key per client.
 * Edge-compatible on all Cloudflare Workers with nodejs_compat.
 */

import * as jose from "jose";
import { isDescopeAppIssuer } from "./descope-app-issuer";
import { computeClaimsAudit, reportClaimsAudit } from "./jwt-claims-audit";
import { mapTokenError, TokenValidationError } from "./jwt-errors";
import { signingKeyId, validationClientFor } from "./jwt-signing-keys";
import type { JWTPayload, ValidateOptions } from "./types";

/**
 * Shape the SDK-verified claims without inventing any. `exp` and `iss` are
 * required (the Descope SDK already rejects a missing or foreign issuer and
 * rewrites it to the project ID); `iat` and `aud` pass through only when the
 * issuer emitted them, so a default can never stand in for issued authority.
 */
function normalizePayload(raw: Record<string, unknown>): JWTPayload {
	const exp = typeof raw.exp === "number" ? raw.exp : undefined;
	if (!exp) {
		throw new TokenValidationError(
			"Token is missing required exp claim",
			"CLAIM_VALIDATION_FAILED",
		);
	}
	if (typeof raw.iss !== "string" || !raw.iss) {
		throw new TokenValidationError(
			"Token is missing required iss claim",
			"CLAIM_VALIDATION_FAILED",
		);
	}

	const aud = audienceClaim(raw.aud);
	return {
		...raw,
		sub: typeof raw.sub === "string" ? raw.sub : undefined,
		email: typeof raw.email === "string" ? raw.email : undefined,
		name: typeof raw.name === "string" ? raw.name : undefined,
		picture: typeof raw.picture === "string" ? raw.picture : undefined,
		client_id:
			typeof raw.client_id === "string"
				? raw.client_id
				: typeof raw.azp === "string"
					? raw.azp
					: undefined,
		iat: typeof raw.iat === "number" ? raw.iat : undefined,
		exp,
		iss: raw.iss,
		aud,
	};
}

/** RFC 7519 `aud`: a string or an array of strings; anything else is absent. */
function audienceClaim(raw: unknown): string | string[] | undefined {
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw) && raw.every((value) => typeof value === "string"))
		return raw;
	return undefined;
}

export async function validateToken(
	token: string,
	options: ValidateOptions,
): Promise<JWTPayload> {
	const { projectId, baseUrl, audience, allowedAudiences = [] } = options;

	if (!token)
		throw new TokenValidationError("Token is required", "MISSING_TOKEN");
	if (!projectId)
		throw new TokenValidationError(
			"Project ID is required",
			"MISSING_PROJECT_ID",
		);

	const primaryAudience = audience || projectId;

	try {
		// Only enforce the `aud` claim when a caller explicitly asks for it
		// (e.g. the MCP edge scoping AIH tokens to a resource server).
		// Descope's own SDK treats audience checking as optional — see
		// "Basic validation without audience checking" in their session-
		// validation docs — and Tedix's own project/session JWTs are not
		// guaranteed to carry an `aud` claim (project-level JWT Template
		// config controls that, not this call site). Requiring it
		// unconditionally here would reject otherwise-valid, correctly
		// signed, correctly issued tokens.
		const audiences =
			audience || allowedAudiences.length > 0
				? [primaryAudience, ...allowedAudiences]
				: undefined;
		const client = await validationClientFor(
			projectId,
			baseUrl,
			signingKeyId(token),
		);
		const authInfo = await client.validateSession(
			token,
			audiences ? { audience: audiences } : undefined,
		);
		const result = normalizePayload(authInfo.token as Record<string, unknown>);

		if (
			!options.allowTediJwt &&
			(result as Record<string, unknown>).entityType === "tedi"
		) {
			throw new TokenValidationError(
				"Tedi JWTs are not accepted on user auth paths",
				"TEDI_JWT_REJECTED",
			);
		}

		if (options.auditClaims) {
			// Measurement must never be able to reject traffic: this sits after the
			// token is fully accepted, and a throwing reporter is swallowed rather
			// than falling into mapTokenError, which would turn a logging bug into
			// an auth failure.
			try {
				// The SDK replaces even app issuers with the project ID. Recover
				// only the app issuer from the exact JWT it just verified.
				const issued = decodeTokenUnsafe(token);
				const iss =
					issued && isDescopeAppIssuer(issued.iss) ? issued.iss : result.iss;
				(options.auditClaims.report ?? reportClaimsAudit)(
					computeClaimsAudit(
						options.auditClaims,
						{ aud: result.aud, iss },
						projectId,
					),
				);
			} catch {
				// An audit reporter is diagnostics only — never fail validation for it.
			}
		}

		return result;
	} catch (error) {
		mapTokenError(error);
	}
}

// =============================================================================
// DECODE HELPERS (no validation)
// =============================================================================

export function decodeTokenUnsafe(token: string): JWTPayload | null {
	try {
		const claims = jose.decodeJwt(token);
		return {
			...claims,
			iat: claims.iat ?? 0,
			exp: claims.exp ?? 0,
			iss: claims.iss ?? "",
			aud: claims.aud ?? "",
		} as JWTPayload;
	} catch {
		return null;
	}
}

export function isTokenExpired(
	token: string,
	clockTolerance = 60,
): boolean | null {
	const payload = decodeTokenUnsafe(token);
	if (!payload?.exp) return null;
	return payload.exp < Math.floor(Date.now() / 1000) - clockTolerance;
}

// =============================================================================
// TOKEN TYPE DETECTION
// =============================================================================

export function isM2MToken(payload: JWTPayload): boolean {
	return !!payload.client_id && !payload.sub && !payload.email;
}

/**
 * A `sub` claim alone does not prove a human: Descope's AIH M2M client-
 * credentials tokens are not guaranteed to omit `sub`.
 * A genuine human OAuth token (Descope AIH, e.g. a ChatGPT/Claude Desktop MCP
 * client login) legitimately carries `client_id` too — it identifies the
 * OAuth relying-party application, not a machine principal — so `client_id`
 * presence alone cannot be the signal either (see the "Descope AIH OAuth user
 * tokens" test case below). The combination this codebase already treats as
 * machine-shaped is `client_id` present AND `email` absent; mirror it here so
 * a token carrying an unexpected `sub` cannot pass as a human caller merely
 * by omitting the one field `isM2MToken` also requires to be absent.
 */
export function isUserToken(payload: JWTPayload): boolean {
	if (!payload.sub) return false;
	if (payload.entityType === "tedi" || typeof payload.tediId === "string") {
		return false;
	}
	if (payload.client_id && !payload.email) return false;
	return true;
}

/**
 * An OAuth access token Descope issued to a client application (an AIH MCP
 * server such as Connect, or an inbound app) rather than a login session. It is
 * signed under `/v1/apps/...` and names its relying party in `azp` or
 * `client_id`, and its authority is the consented scope set, not the user's
 * full role. It still carries the project id in `aud`, so an audience check
 * cannot tell it apart from a session JWT. Session-only paths reject it; the MCP
 * edge validates it and forwards it over the service binding instead.
 *
 * Pass the token's own claims (`decodeTokenUnsafe` after validation): the
 * Descope SDK rewrites a validated payload's `iss` to the bare project id.
 */
export function isOAuthClientToken(payload: JWTPayload): boolean {
	return (
		!!(payload.client_id || payload.azp) || isDescopeAppIssuer(payload.iss)
	);
}
