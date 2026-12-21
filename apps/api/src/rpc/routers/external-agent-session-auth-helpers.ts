import { decodeTokenUnsafe, validateToken } from "@tedix/auth/jwt";
import { WorkloadIdentityError } from "@tedix/auth/workload-oidc";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { BaseContext } from "../context";

export interface VerifiedWorkloadAssertion {
	issuer: string;
	audience: string;
	subject: string;
	jti: string;
	issuedAt: number;
	expiresAt: number;
}

/**
 * Accept the client-credentials token an `aih_m2m` principal minted with its
 * own binding client. Only that client's token opens this principal's
 * sessions; the token's scopes are not consulted because the principal's
 * stored ceiling bounds the session credential, and the token itself never
 * reaches the gateway as a session.
 */
export async function verifyM2mBindingToken(
	context: BaseContext,
	token: string,
	binding: { clientId: string },
): Promise<VerifiedWorkloadAssertion> {
	let payload;
	try {
		payload = await validateToken(token, {
			projectId: context.env.DESCOPE_PROJECT_ID,
			baseUrl: context.env.DESCOPE_BASE_URL,
			auditClaims: {
				surface: "api:workload-binding",
				expected: [context.env.DESCOPE_PROJECT_ID],
			},
		});
	} catch (error) {
		throw new WorkloadIdentityError(
			"External-agent binding token is invalid",
			"invalid_token",
			error,
		);
	}
	if (!payload.client_id || payload.email)
		throw new WorkloadIdentityError(
			"External-agent binding token is not a client-credentials token",
			"invalid_token",
		);
	if (payload.client_id !== binding.clientId)
		throw new WorkloadIdentityError(
			"Workload identity subject does not match the bound principal",
			"subject_mismatch",
		);
	const now = Math.floor(Date.now() / 1_000);
	const issued = decodeTokenUnsafe(token);
	return {
		// The SDK rewrites a validated issuer to the bare project id; keep the
		// issuer as emitted so replay rows and audit metadata name the resource.
		issuer: issued?.iss || payload.iss,
		audience: Array.isArray(payload.aud)
			? payload.aud.join(" ")
			: (payload.aud ?? ""),
		subject: payload.client_id,
		jti:
			typeof payload.jti === "string" && payload.jti
				? payload.jti
				: await sha256Hex(token),
		issuedAt: typeof payload.iat === "number" ? payload.iat : now,
		expiresAt: payload.exp,
	};
}

// The private API overlay selects one organization for the guarded pilot.
export function routeMcpAttributionToLogs(
	env: CloudflareEnv,
	organizationId: string,
): boolean {
	return (
		(env as { MCP_ATTRIBUTION_LOGS_PILOT_ORG?: string })
			.MCP_ATTRIBUTION_LOGS_PILOT_ORG === organizationId
	);
}
