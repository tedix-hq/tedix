import { validateGithubActionsClaims } from "./github-actions-workload-claims.ts";
import { parseWorkloadJwt } from "./workload-jwt.ts";
import {
	GITHUB_ACTIONS_OIDC_JWKS_URL,
	type VerifiedGithubActionsWorkload,
	WorkloadIdentityError,
} from "./workload-oidc.ts";

let jwksCache:
	| { expiresAt: number; keys: Array<JsonWebKey & { kid?: string }> }
	| undefined;

async function githubJwk(kid: string): Promise<JsonWebKey> {
	const now = Date.now();
	if (!jwksCache || jwksCache.expiresAt <= now) {
		const unavailable = (message: string, cause?: unknown) =>
			new WorkloadIdentityError(message, "unavailable", cause);
		let body: { keys?: Array<JsonWebKey & { kid?: string }> };
		try {
			const response = await fetch(GITHUB_ACTIONS_OIDC_JWKS_URL, {
				headers: { Accept: "application/json" },
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok)
				throw unavailable(`GitHub JWKS returned ${response.status}`);
			body = (await response.json()) as typeof body;
		} catch (error) {
			if (error instanceof WorkloadIdentityError) throw error;
			throw unavailable("GitHub signing keys are unavailable", error);
		}
		if (!Array.isArray(body.keys)) throw unavailable("GitHub JWKS has no keys");
		jwksCache = { expiresAt: now + 30_000, keys: body.keys };
	}
	const key = jwksCache.keys.find((candidate) => candidate.kid === kid);
	if (!key) throw new Error("GitHub signing key not found");
	return key;
}

export async function verifyGithubActionsWorkloadToken(
	token: string,
	options: {
		expectedSubject: string;
		expectedAudience?: string;
		jwk?: JsonWebKey;
	},
): Promise<VerifiedGithubActionsWorkload> {
	try {
		const parsed = parseWorkloadJwt(token);
		if (parsed.header.alg !== "RS256" || typeof parsed.header.kid !== "string")
			throw new Error("Unexpected token algorithm or key id");
		const key = await crypto.subtle.importKey(
			"jwk",
			options.jwk ?? (await githubJwk(parsed.header.kid)),
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["verify"],
		);
		if (
			!(await crypto.subtle.verify(
				"RSASSA-PKCS1-v1_5",
				key,
				new Uint8Array(parsed.signature),
				new Uint8Array(parsed.signingInput),
			))
		)
			throw new Error("Invalid token signature");
		return validateGithubActionsClaims(parsed.payload, options);
	} catch (error) {
		if (error instanceof WorkloadIdentityError) throw error;
		throw new WorkloadIdentityError(
			"Workload identity token validation failed",
			"invalid_token",
			error,
		);
	}
}
