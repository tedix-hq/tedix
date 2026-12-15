/**
 * @tedix/auth - JWT Validation
 *
 * SDK-native validation via Descope's validateSession(), including AIH
 * MCP-server issuer support (node-sdk 2.5.0+). Tedix fetches and caches the
 * signing keys itself and hands the SDK one static key per client.
 * Edge-compatible on all Cloudflare Workers with nodejs_compat.
 */

import type DescopeSdkFactory from "@descope/node-sdk";
import type {
	ClaimsAuditEvent,
	JWTPayload,
	ValidateOptions,
} from "@tedix/auth/types";
import * as jose from "jose";
import { trimTrailingSlashes } from "./utils.ts";

// =============================================================================
// SIGNING KEYS AND SDK VALIDATION CLIENTS
// =============================================================================

type DescopeValidationClient = ReturnType<typeof DescopeSdkFactory>;

export function normalizeDescopeBaseUrl(baseUrl?: string): string | undefined {
	const normalized =
		baseUrl === undefined ? undefined : trimTrailingSlashes(baseUrl.trim());
	if (!normalized) return undefined;
	return normalized.replace(/\/v1\/apps$/, "");
}

/**
 * Longest one signing-key fetch may take. A healthy fetch takes about 10 ms,
 * so a fetch still pending after this is stuck, not slow.
 */
const VALIDATION_BUDGET_MS = 3_000;
/** Refresh a key set this old on the next validation that finds it. */
const KEYS_TTL_MS = 10 * 60_000;
/** Never verify with a key set this old, even when refreshing it fails. */
const KEYS_MAX_AGE_MS = 60 * 60_000;
/** An unknown key id refetches the set at most this often. */
const UNKNOWN_KID_COOLDOWN_MS = 30_000;
/** After a failed fetch, validations without a usable key wait this long. */
const FAILED_FETCH_COOLDOWN_MS = 5_000;

type SigningKeySet = {
	/** Each published key as JSON, by key id. */
	jwks: Map<string, string>;
	/** SDK clients pinned to one published key each. */
	clients: Map<string, { jwk: string; client: DescopeValidationClient }>;
	fetchedAt: number;
	refreshStartedAt: number;
	failedAt: number;
};

const signingKeySets = new Map<string, SigningKeySet>();
const keyFetchClients = new Map<string, DescopeValidationClient>();

async function createDescopeClient(
	projectId: string,
	baseUrl: string | undefined,
	publicKey?: string,
): Promise<DescopeValidationClient> {
	const { default: DescopeSdk } = await import("@descope/node-sdk");
	return DescopeSdk({ projectId, baseUrl, publicKey });
}

class KeyFetchBudgetExceeded extends Error {}

function withValidationBudget<T>(promise: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new KeyFetchBudgetExceeded()),
			VALIDATION_BUDGET_MS,
		);
	});
	promise.catch(() => {});
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Fetch the project's published signing keys, the same routes the SDK uses.
 * The fetch belongs to the calling request and is never shared with another.
 */
async function fetchSigningKeys(
	scope: string,
	projectId: string,
	baseUrl: string | undefined,
): Promise<Map<string, string>> {
	let client = keyFetchClients.get(scope);
	if (!client) {
		client = await createDescopeClient(projectId, baseUrl);
		keyFetchClients.set(scope, client);
	}
	const fetchFrom = async (version: string): Promise<unknown[]> => {
		const response = await client.httpClient.get(
			`${version}/keys/${projectId}`,
		);
		if (!response.ok) {
			throw Object.assign(
				new Error(`failed to fetch public keys, status ${response.status}`),
				{ status: response.status },
			);
		}
		const body = (await response.json().catch(() => undefined)) as
			| { keys?: unknown }
			| undefined;
		if (!Array.isArray(body?.keys)) {
			throw Object.assign(new Error("public key response is not a key set"), {
				notKeySet: true,
			});
		}
		return body.keys;
	};
	let keys: unknown[];
	try {
		keys = await fetchFrom("v3");
	} catch (error) {
		const { status, notKeySet } = error as {
			status?: number;
			notKeySet?: boolean;
		};
		if (status !== 404 && !notKeySet) throw error;
		keys = await fetchFrom("v2");
	}
	const jwks = new Map<string, string>();
	for (const jwk of keys) {
		const kid = (jwk as { kid?: unknown } | null)?.kid;
		if (typeof kid === "string" && kid) jwks.set(kid, JSON.stringify(jwk));
	}
	if (jwks.size === 0) throw new Error("public key set has no usable keys");
	return jwks;
}

/**
 * Return an SDK client pinned to the key that signed the token.
 *
 * The SDK's own key cache shares one refresh promise between every validation
 * on a client. On Workers that fetch belongs to the request that started it:
 * once that request ends, every later validation waiting on it stalls or is
 * rejected, and the client had to be replaced. Tedix therefore fetches the key
 * set itself, in the request that needs it, and gives the SDK one static key
 * per client, so the SDK never fetches and still runs the full signature,
 * issuer, session and DPoP checks.
 *
 * A stale set is refreshed by one request at a time while others keep using
 * it; a refresh that fails leaves the set in use until its maximum age.
 */
async function validationClientFor(
	projectId: string,
	baseUrl: string | undefined,
	kid: string,
): Promise<DescopeValidationClient> {
	const normalizedBaseUrl = normalizeDescopeBaseUrl(baseUrl);
	const scope = `${normalizedBaseUrl || "default"}:${projectId}`;
	let set = signingKeySets.get(scope);
	if (!set) {
		set = {
			jwks: new Map(),
			clients: new Map(),
			fetchedAt: 0,
			refreshStartedAt: 0,
			failedAt: 0,
		};
		signingKeySets.set(scope, set);
	}

	const now = Date.now();
	const age = now - set.fetchedAt;
	const usable = set.jwks.has(kid) && age < KEYS_MAX_AGE_MS;
	const shouldFetch = usable
		? age >= KEYS_TTL_MS && now - set.refreshStartedAt >= VALIDATION_BUDGET_MS
		: (set.fetchedAt === 0 || age >= UNKNOWN_KID_COOLDOWN_MS) &&
			now - set.failedAt >= FAILED_FETCH_COOLDOWN_MS;
	if (shouldFetch) {
		set.refreshStartedAt = now;
		try {
			const jwks = await withValidationBudget(
				fetchSigningKeys(scope, projectId, normalizedBaseUrl),
			);
			set.jwks = jwks;
			set.fetchedAt = Date.now();
			for (const [clientKid, pinned] of set.clients) {
				if (jwks.get(clientKid) !== pinned.jwk) set.clients.delete(clientKid);
			}
		} catch (error) {
			set.failedAt = Date.now();
			console.warn({
				event: "auth.signing_keys_fetch_failed",
				reason:
					error instanceof KeyFetchBudgetExceeded
						? "budget_exceeded"
						: "fetch_failed",
				budgetMs: VALIDATION_BUDGET_MS,
				keepsCachedKey: usable,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	const jwk = set.jwks.get(kid);
	if (!jwk || Date.now() - set.fetchedAt >= KEYS_MAX_AGE_MS) {
		if (set.fetchedAt === 0 || Date.now() - set.fetchedAt >= KEYS_MAX_AGE_MS) {
			throw new TokenValidationError(
				"Token signing keys are temporarily unavailable",
				"KEYS_UNAVAILABLE",
			);
		}
		throw new TokenValidationError(
			"Token was signed with an unknown key",
			"VALIDATION_FAILED",
		);
	}
	let pinned = set.clients.get(kid);
	if (pinned?.jwk !== jwk) {
		pinned = {
			jwk,
			client: await createDescopeClient(projectId, normalizedBaseUrl, jwk),
		};
		set.clients.set(kid, pinned);
	}
	return pinned.client;
}

function signingKeyId(token: string): string {
	let kid: unknown;
	try {
		kid = jose.decodeProtectedHeader(token).kid;
	} catch (error) {
		throw new TokenValidationError(
			"Token is not a well-formed JWT",
			"VALIDATION_FAILED",
			error,
		);
	}
	if (typeof kid !== "string" || !kid) {
		throw new TokenValidationError(
			"Token header names no signing key",
			"VALIDATION_FAILED",
		);
	}
	return kid;
}

// =============================================================================
// ERRORS
// =============================================================================

export class TokenValidationError extends Error {
	constructor(
		message: string,
		public readonly code: string,
		public readonly cause?: unknown,
	) {
		super(message);
		this.name = "TokenValidationError";
	}
}

function mapTokenError(error: unknown, prefix = "Token"): never {
	if (error instanceof TokenValidationError) throw error;

	const msg = error instanceof Error ? error.message : String(error);
	const name = error instanceof Error ? error.name : "";

	if (
		name === "JWTExpired" ||
		msg.includes("expired") ||
		msg.includes('"exp" claim')
	) {
		throw new TokenValidationError("Token has expired", "TOKEN_EXPIRED", error);
	}
	if (
		name === "JWTClaimValidationFailed" ||
		msg.includes("audience") ||
		msg.includes("issuer") ||
		msg.includes("claim")
	) {
		throw new TokenValidationError(
			`Token claim validation failed: ${msg}`,
			"CLAIM_VALIDATION_FAILED",
			error,
		);
	}
	if (name === "JWSSignatureVerificationFailed" || msg.includes("signature")) {
		throw new TokenValidationError(
			"Token signature verification failed",
			"SIGNATURE_INVALID",
			error,
		);
	}

	throw new TokenValidationError(
		`${prefix} validation failed: ${msg}`,
		"VALIDATION_FAILED",
		error,
	);
}

// =============================================================================
// PAYLOAD NORMALIZATION
// =============================================================================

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

// =============================================================================
// CLAIMS AUDIT (measurement for the audience/issuer enforcement rollout)
// =============================================================================

/** Normalize an `aud` claim, which is a string or an array per RFC 7519. */
function audienceList(raw: unknown): string[] {
	if (typeof raw === "string") return [raw];
	if (Array.isArray(raw)) return raw.filter((a) => typeof a === "string");
	return [];
}

/**
 * Pure: what would audience and issuer enforcement have done for this token?
 *
 * Compare the audience to this surface's expectations and the issuer to
 * the canonical project ID. The caller preserves the original app issuer;
 * a Descope app issuer of the same project counts as expected.
 *
 * A token with no `aud` at all is NOT counted as a rejection — Tedix's own
 * session JWTs are not guaranteed to carry one (that is project-level JWT
 * template config), so treating absence as failure would swamp the signal with
 * traffic that enforcement would have to special-case anyway. It is reported
 * separately via `missingAudienceClaim` so the decision stays visible.
 */
export function computeClaimsAudit(
	audit: NonNullable<ValidateOptions["auditClaims"]>,
	claims: { aud?: unknown; iss?: unknown },
	projectId: string,
): ClaimsAuditEvent {
	const actualAudiences = audienceList(claims.aud);
	const satisfiesExpected = actualAudiences.some((a) =>
		audit.expected.includes(a),
	);
	const actualIssuer = typeof claims.iss === "string" ? claims.iss : "";
	const wouldRejectAudience = actualAudiences.length > 0 && !satisfiesExpected;
	const wouldRejectIssuer =
		actualIssuer !== projectId && !isProjectAppIssuer(actualIssuer, projectId);
	return {
		surface: audit.surface,
		expectedAudiences: audit.expected,
		actualAudiences,
		wouldRejectAudience,
		passedOnlyViaProjectId:
			!satisfiesExpected && actualAudiences.includes(projectId),
		missingAudienceClaim: actualAudiences.length === 0,
		expectedIssuer: projectId,
		actualIssuer,
		wouldRejectIssuer,
		wouldReject: wouldRejectAudience || wouldRejectIssuer,
	};
}

const CLAIMS_AUDIT_REPEAT_MS = 60 * 60 * 1000;
const CLAIMS_AUDIT_MAX_FINDINGS = 64;
const claimsAuditFindings = new Map<string, { at: number; repeats: number }>();

/**
 * Default audit reporter, with the same shape on every surface so a single
 * log query covers the rollout window. Emits claim values (`aud`, `iss`,
 * `surface`) but never the token itself.
 *
 * Tokens that pass every check are not logged. A flagged token repeats the
 * same finding on every request, so each isolate logs one finding at most
 * once an hour; `repeats` counts the identical tokens it skipped since then.
 */
export function reportClaimsAudit(
	event: ClaimsAuditEvent,
	now = Date.now(),
): void {
	if (
		!event.wouldReject &&
		!event.passedOnlyViaProjectId &&
		!event.missingAudienceClaim
	)
		return;
	const key = JSON.stringify([
		event.surface,
		event.actualAudiences,
		event.actualIssuer,
		event.wouldReject,
		event.passedOnlyViaProjectId,
		event.missingAudienceClaim,
	]);
	const seen = claimsAuditFindings.get(key);
	if (seen && now - seen.at < CLAIMS_AUDIT_REPEAT_MS) {
		seen.repeats++;
		return;
	}
	if (!seen && claimsAuditFindings.size >= CLAIMS_AUDIT_MAX_FINDINGS)
		claimsAuditFindings.delete(claimsAuditFindings.keys().next().value!);
	claimsAuditFindings.set(key, { at: now, repeats: 0 });
	console.warn({
		event: "auth.claims_audit",
		...event,
		repeats: seen?.repeats ?? 0,
	});
}

// =============================================================================
// TOKEN VALIDATION
// =============================================================================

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
 * credentials tokens are NOT guaranteed to omit `sub` (see
 * `shouldAttemptAihM2mScopeHydration` in apps/mcp/src/auth-helpers.ts, which
 * treats `hasClientId && !hasHumanEmail` — not `sub` presence/absence — as
 * the authoritative "this is a machine client" signal, because Descope's
 * SDK-normalized payload shape for these tokens is not fully self-describing).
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

export function isDescopeAppIssuer(issuer: string): boolean {
	try {
		return new URL(issuer).pathname.startsWith("/v1/apps/");
	} catch {
		return false;
	}
}

/** A Descope app issuer such as `/v1/apps/agentic/<project>/<app>` of this project. */
function isProjectAppIssuer(issuer: string, projectId: string): boolean {
	if (!isDescopeAppIssuer(issuer)) return false;
	return new URL(issuer).pathname
		.slice("/v1/apps/".length)
		.split("/")
		.includes(projectId);
}
