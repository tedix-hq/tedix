import type { WorkloadJwtPayload } from "./workload-jwt.ts";
import {
	GITHUB_ACTIONS_OIDC_ISSUER,
	TEDIX_EXTERNAL_AGENT_WORKLOAD_AUDIENCE,
	type VerifiedGithubActionsWorkload,
	WorkloadIdentityError,
} from "./workload-oidc.ts";

/** Checks claim values only. The caller must authenticate the token separately. */
export function validateGithubActionsClaims(
	payload: WorkloadJwtPayload,
	options: { expectedSubject: string; expectedAudience?: string },
): VerifiedGithubActionsWorkload {
	const { aud, exp, iat, iss, jti, sub } = payload;
	const now = Math.floor(Date.now() / 1_000);
	const audience =
		options.expectedAudience ?? TEDIX_EXTERNAL_AGENT_WORKLOAD_AUDIENCE;
	const audiences = Array.isArray(aud)
		? aud
		: typeof aud === "string"
			? [aud]
			: [];
	if (
		iss !== GITHUB_ACTIONS_OIDC_ISSUER ||
		!audiences.some((candidate) => candidate === audience) ||
		typeof iat !== "number" ||
		typeof exp !== "number" ||
		iat > now + 5 ||
		now >= exp ||
		now - iat > 600
	)
		throw new Error("Invalid token claims");
	if (sub !== options.expectedSubject)
		throw new WorkloadIdentityError(
			"Workload identity subject does not match the bound principal",
			"subject_mismatch",
		);
	if (typeof jti !== "string" || !jti)
		throw new WorkloadIdentityError(
			"Workload identity token must carry a replay identifier",
			"missing_jti",
		);
	return {
		issuer: GITHUB_ACTIONS_OIDC_ISSUER,
		audience,
		subject: sub,
		jti,
		issuedAt: iat,
		expiresAt: exp,
	};
}
