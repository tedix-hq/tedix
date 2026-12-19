import { buildPlatformOrigin } from "@tedix/tenant-directory";

export const GITHUB_ACTIONS_OIDC_ISSUER =
	"https://token.actions.githubusercontent.com";
export const GITHUB_ACTIONS_OIDC_JWKS_URL =
	"https://token.actions.githubusercontent.com/.well-known/jwks";
export const TEDIX_EXTERNAL_AGENT_WORKLOAD_AUDIENCE = `${buildPlatformOrigin("api")}/external-agent/session-exchange`;

export class WorkloadIdentityError extends Error {
	constructor(
		message: string,
		public readonly code:
			| "invalid_token"
			| "missing_jti"
			| "scope_escalation"
			| "subject_mismatch"
			| "unavailable",
		public readonly cause?: unknown,
	) {
		super(message);
		this.name = "WorkloadIdentityError";
	}
}

export interface VerifiedGithubActionsWorkload {
	issuer: typeof GITHUB_ACTIONS_OIDC_ISSUER;
	audience: string;
	subject: string;
	jti: string;
	issuedAt: number;
	expiresAt: number;
}
