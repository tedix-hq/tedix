import { resolveProductSession } from "@tedix/auth/product-session-cookies";
import { decodeUnverifiedJwtClaims } from "@tedix/auth/web";
import {
	CMS_BROKER_SESSION_COOKIE,
	type CmsProductSessionDiagnostic,
} from "./session-broker-config";

/**
 * Return privacy-safe claim-shape diagnostics for a product session. The raw
 * token and all user/tenant identifiers deliberately remain outside the
 * result so a rejected Loader-bound session can be observed without leaking
 * credentials or personal data into Worker logs.
 */
export function diagnoseCmsProductSession(
	request: Request,
	expected: { projectId: string | undefined; tenantId: string },
): CmsProductSessionDiagnostic | null {
	const session = resolveProductSession(
		request.headers.get("Cookie"),
		CMS_BROKER_SESSION_COOKIE,
	);
	if (!session) return null;
	const claims = decodeUnverifiedJwtClaims(session);
	if (!claims) return null;
	const audience = Array.isArray(claims.aud)
		? claims.aud.filter((value): value is string => typeof value === "string")
		: typeof claims.aud === "string"
			? [claims.aud]
			: [];
	const projectId = expected.projectId;
	return {
		audienceMatchesProject:
			audience.length === 0 ||
			Boolean(projectId && audience.some((value) => value.includes(projectId))),
		dctMatchesTenant: claims.dct === expected.tenantId,
		expiresInFuture:
			typeof claims.exp === "number" &&
			claims.exp > Math.floor(Date.now() / 1000),
		hasEmail: typeof claims.email === "string" && claims.email.length > 0,
		hasSubject: typeof claims.sub === "string" && claims.sub.length > 0,
		issuerIsProjectId: Boolean(projectId && claims.iss === projectId),
		issuerMatchesProject:
			typeof claims.iss !== "string" ||
			Boolean(projectId && claims.iss.includes(projectId)),
	};
}

const CMS_AUTH_REJECTION_CODES = new Set([
	"missing_session",
	"missing_email",
	"issuer_mismatch",
	"audience_mismatch",
	"human_assertion_disabled",
	"human_assertion_format",
	"human_assertion_json",
	"human_assertion_signature",
	"human_assertion_binding",
	...[
		"unknown",
		"ERR_JOSE_GENERIC",
		"ERR_JOSE_ALG_NOT_ALLOWED",
		"ERR_JOSE_NOT_SUPPORTED",
		"ERR_JWT_CLAIM_VALIDATION_FAILED",
		"ERR_JWT_EXPIRED",
		"ERR_JWT_INVALID",
		"ERR_JWS_INVALID",
		"ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
		"ERR_JWK_INVALID",
		"ERR_JWKS_INVALID",
		"ERR_JWKS_NO_MATCHING_KEY",
		"ERR_JWKS_MULTIPLE_MATCHING_KEYS",
		"ERR_JWKS_TIMEOUT",
	].map((code) => `jwt_validation:${code}`),
]);

/** Project only canonical auth event codes from Worker Loader console arguments. */
export function cmsAuthRejectionCodes(
	logs: readonly { message: unknown }[],
): string[] {
	const codes = new Set<string>();
	for (const log of logs) {
		const messages = Array.isArray(log.message) ? log.message : [log.message];
		for (const message of messages) {
			if (typeof message !== "string") continue;
			try {
				const data: unknown = JSON.parse(message);
				if (
					data &&
					typeof data === "object" &&
					"event" in data &&
					data.event === "cms.descope_auth_rejected" &&
					"code" in data &&
					typeof data.code === "string" &&
					CMS_AUTH_REJECTION_CODES.has(data.code)
				)
					codes.add(data.code);
			} catch {
				// Tenant log strings are untrusted; never relay malformed content.
			}
		}
	}
	return [...codes];
}

/** Diagnose only transport shape; never expose authentication material or URL queries. */
export function diagnoseCmsTenantRejection(
	tenantRequest: Request,
	response: Response,
): { hasProjectedSession: boolean; redirectPath: string | null } {
	const cookie = tenantRequest.headers.get("Cookie") ?? "";
	const authorization = tenantRequest.headers.get("Authorization") ?? "";
	const location = response.headers.get("Location");
	let redirectPath: string | null = null;
	if (location) {
		try {
			const redirect = new URL(location, tenantRequest.url);
			if (redirect.protocol === "https:" || redirect.protocol === "http:") {
				redirectPath = redirect.pathname;
			}
		} catch {
			// A malformed Location has no useful redirect path.
		}
	}
	return {
		hasProjectedSession:
			/(?:^|;\s*)DS=[^;\s]+/.test(cookie) ||
			/^Bearer\s+\S+/i.test(authorization),
		redirectPath,
	};
}
