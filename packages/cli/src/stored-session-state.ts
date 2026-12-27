import { decodeUnverifiedJwtClaims as decodeJwtPayload } from "@tedix/auth/web";
import { hash } from "node:crypto";
import type { WorkspaceCredential } from "./credential-store";

// The skew covers the whole request, so a token nearing expiry is renewed
// before use. An expired token can fail inside a successful MCP response.
const SESSION_REFRESH_SKEW_SECONDS = 120;

export function accessTokenHash(token: string): string {
	// Fingerprint the rejected OAuth token across the renewal subprocess.
	return hash("sha256", token, "hex");
}

export function sessionAccessTokenExpiry(
	credential: Pick<
		WorkspaceCredential,
		"accessTokenExpiresAtSeconds" | "oauthTokens"
	>,
): number | undefined {
	const token = credential.oauthTokens?.access_token;
	const exp = token ? decodeJwtPayload(token)?.exp : undefined;
	return typeof exp === "number" && Number.isFinite(exp)
		? exp
		: credential.accessTokenExpiresAtSeconds;
}

/** Whether a stored session is expired or close enough that it should be renewed first. */
export function sessionNeedsRefresh(
	credential: Pick<
		WorkspaceCredential,
		| "accessTokenExpiresAtSeconds"
		| "oauthTokens"
		| "oauthRefreshInvalidated"
		| "oauthRefreshPending"
	>,
	nowSeconds: number = Math.floor(Date.now() / 1000),
	rejectedTokenHash?: string,
): boolean {
	if (credential.oauthRefreshInvalidated || credential.oauthRefreshPending)
		return true;
	if (!credential.oauthTokens?.refresh_token) return false;
	if (!credential.oauthTokens.access_token) return true;
	if (
		rejectedTokenHash &&
		accessTokenHash(credential.oauthTokens.access_token) === rejectedTokenHash
	)
		return true;
	// A missing/zero expiry is unknown, not fresh — renew rather than gamble.
	const expiresAt = sessionAccessTokenExpiry(credential);
	return !expiresAt || expiresAt - nowSeconds <= SESSION_REFRESH_SKEW_SECONDS;
}

const SESSION_REFRESH_OUTCOMES = [
	"refreshed",
	"not-needed",
	"deferred-dark-wake",
	"deferred-offline",
	"unavailable",
	"invalidated",
	"uncertain",
	"scope-expanded",
	"failed",
] as const;

export type SessionRefreshOutcome = (typeof SESSION_REFRESH_OUTCOMES)[number];

export function isSessionRefreshOutcome(
	value: string,
): value is SessionRefreshOutcome {
	return SESSION_REFRESH_OUTCOMES.some((outcome) => outcome === value);
}

export function sessionRefreshDeferralMessage(
	outcome: SessionRefreshOutcome,
): string | undefined {
	if (outcome === "deferred-dark-wake")
		return "Stored login renewal deferred (deferred-dark-wake). Retry with the Mac fully awake and its lid open, or on power.";
	if (outcome === "deferred-offline")
		return "Stored login renewal deferred (deferred-offline). Retry once the sign-in server is reachable.";
}
