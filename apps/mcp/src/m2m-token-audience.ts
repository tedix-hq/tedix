import { M2mAudiencePolicySchema } from "@tedix/api-contract/schemas/app";
import { parseTedixMcpAudience } from "@tedix/auth/aih-audiences";
import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { hasResourceAudience } from "@tedix/auth/resource-audience";
import { DESCOPE_MANAGEMENT_BASE_URL } from "@tedix/auth/types";
import { trackMcpEvent } from "./mcp/utils/analytics";

export interface M2mAudienceAudit {
	outcome: M2mAudienceOutcome;
	/** Set only for a mismatch: which kind, never the audience values. */
	mismatchReason?: M2mAudienceMismatchReason;
	issuerShape: AihM2mIssuerShape;
}

export function getPayloadString(
	payload: Record<string, unknown>,
	key: string,
): string | null {
	const value = payload[key];
	return typeof value === "string" && value ? value : null;
}

export function resolveMcpExpectedAudience(options: {
	hostname: string;
	authMode?: string;
	configuredAudience?: string;
}): string | null {
	if (options.authMode !== "proxy-target") {
		return `https://${options.hostname}/mcp`;
	}

	return options.configuredAudience?.trim() || null;
}

type AihClientCredentialsShapeOptions = {
	token: string;
	projectId: string;
	expectedAudience?: string;
	mcpServerId?: string;
};

/** Which signed issuer form an AIH client-credentials token carries. */
export type AihM2mIssuerShape = "legacy" | "current";

/**
 * Classify the unverified token before the SDK normalizes its issuer.
 * The edge validates the signature and checks the client registration
 * separately. Only the current shape defers audience enforcement to the
 * resource's machine audience policy.
 */
export function detectAihClientCredentialsIssuer(
	options: AihClientCredentialsShapeOptions,
): AihM2mIssuerShape | null {
	if (!options.expectedAudience || !options.mcpServerId) return null;
	const payload = decodeTokenUnsafe(options.token);
	if (payload?.tedixWorkloadFederation === true) return null;
	const legacyIssuerPrefix = `${DESCOPE_MANAGEMENT_BASE_URL}/v1/apps/agentic/${options.projectId}/`;
	const legacyIssuer =
		typeof payload?.iss === "string" &&
		payload.iss.startsWith(legacyIssuerPrefix);
	const legacyIssuerMatchesServer =
		payload?.iss === `${legacyIssuerPrefix}${options.mcpServerId}`;
	const isAihClientCredentials =
		typeof payload?.azp === "string" &&
		payload.azp.length > 0 &&
		typeof payload.sub === "string" &&
		/^TPA[A-Za-z0-9_-]+$/.test(payload.sub) &&
		(!legacyIssuer || legacyIssuerMatchesServer);
	if (!isAihClientCredentials) return null;
	return legacyIssuer ? "legacy" : "current";
}

/** How an M2M token's `aud` compares with the resource it was presented to. */
export type M2mAudienceOutcome = "match" | "mismatch" | "missing";

/**
 * Classify a signature-verified M2M token against the MCP resource URL with
 * the same rule human tokens are held to ({@link hasResourceAudience}).
 * Measurement only: no caller is accepted or rejected on this value.
 */
export function classifyM2mTokenAudience(
	claims: { aud?: unknown; azp?: unknown; iss?: unknown },
	resource: string,
): M2mAudienceOutcome {
	if (hasResourceAudience(claims, resource)) return "match";
	const aud = claims.aud;
	const present =
		(typeof aud === "string" && aud.length > 0) ||
		(Array.isArray(aud) &&
			aud.some((value) => typeof value === "string" && value.length > 0));
	return present ? "mismatch" : "missing";
}

/**
 * Why a present `aud` is not this resource. `other_tedix_server` is the replay
 * signal: a token minted for a different Tedix MCP server.
 */
export type M2mAudienceMismatchReason =
	| "other_tedix_server"
	| "resource_with_extra"
	| "same_host_variant"
	| "client_project_only"
	| "other";

/** Classify a mismatching `aud` into one bounded reason. Measurement only. */
export function classifyM2mAudienceMismatch(
	claims: { aud?: unknown; azp?: unknown },
	resource: string,
): M2mAudienceMismatchReason {
	const values = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	if (
		values.some(
			(value) => value !== resource && parseTedixMcpAudience(value) !== null,
		)
	)
		return "other_tedix_server";
	if (values.includes(resource)) return "resource_with_extra";
	const host = URL.parse(resource)?.hostname;
	if (host && values.some((value) => URL.parse(value)?.hostname === host))
		return "same_host_variant";
	if (
		values.every(
			(value) => value === claims.azp || /^P[A-Za-z0-9]+$/.test(value),
		)
	)
		return "client_project_only";
	return "other";
}

/** One token's audience measurement, with the reason when it mismatches. */
export function auditM2mTokenAudience(
	claims: { aud?: unknown; azp?: unknown; iss?: unknown },
	resource: string,
	issuerShape: AihM2mIssuerShape,
): M2mAudienceAudit {
	const outcome = classifyM2mTokenAudience(claims, resource);
	return {
		outcome,
		issuerShape,
		...(outcome === "mismatch"
			? { mismatchReason: classifyM2mAudienceMismatch(claims, resource) }
			: {}),
	};
}

/** What the server's M2M audience policy does with one resolved token. */
export interface M2mAudiencePolicyDecision {
	mode: "audit" | "enforce";
	reject: boolean;
	revision?: number;
	/** Audit-only acceptance is past the policy's retirement date. */
	auditRetired?: boolean;
}

/**
 * Apply the resource's M2M audience policy. Resource-wide enforcement
 * does not depend on registration lookup; selective enforcement uses
 * only client IDs resolved against this server's registrations.
 */
export function decideM2mAudiencePolicy(input: {
	policy: unknown;
	outcome: M2mAudienceOutcome;
	resolvedClientId: string | undefined;
	now: Date;
}): M2mAudiencePolicyDecision {
	const parsed = M2mAudiencePolicySchema.safeParse(input.policy);
	if (!parsed.success) return { mode: "audit", reject: false };
	const policy = parsed.data;
	const enforced =
		policy.enforceAll ||
		(input.resolvedClientId !== undefined &&
			policy.enforce.some(
				(entry) => entry.clientId === input.resolvedClientId,
			));
	if (enforced)
		return {
			mode: "enforce",
			reject: input.outcome !== "match",
			revision: policy.revision,
		};
	return {
		mode: "audit",
		reject: false,
		revision: policy.revision,
		...(policy.auditRetiresAt &&
		Date.parse(policy.auditRetiresAt) <= input.now.getTime()
			? { auditRetired: true }
			: {}),
	};
}

/**
 * Emit one bounded event per AIH M2M validation once the signed client has
 * been resolved against this server. `credentialMode` is `aih-m2m` when the
 * registered client was found and `unresolved` otherwise. Never carries the
 * token or its audience values.
 */
export function recordM2mTokenAudience(
	env: CloudflareEnv,
	input: {
		audit: M2mAudienceAudit;
		payload: Record<string, unknown>;
		clientResolved: boolean;
		mcpServerId?: string;
		appId?: string;
		appSlug?: string;
		policy?: M2mAudiencePolicyDecision;
	},
): void {
	const { outcome, issuerShape, mismatchReason } = input.audit;
	const credentialMode = input.clientResolved ? "aih-m2m" : "unresolved";
	trackMcpEvent(env, {
		timestamp: new Date().toISOString(),
		eventType: "auth_audience",
		appId: input.appId,
		appSlug: input.appSlug,
		authType: "m2m",
		clientId:
			getPayloadString(input.payload, "azp") ??
			getPayloadString(input.payload, "client_id") ??
			undefined,
		success: outcome === "match",
		errorCode: outcome === "match" ? undefined : outcome,
		metadata: {
			audienceOutcome: outcome,
			...(mismatchReason ? { mismatchReason } : {}),
			issuerShape,
			credentialMode,
			...(input.mcpServerId ? { mcpServerId: input.mcpServerId } : {}),
			...(input.policy
				? {
						policyMode: input.policy.mode,
						policyRejected: input.policy.reject,
						...(input.policy.revision !== undefined
							? { policyRevision: input.policy.revision }
							: {}),
						...(input.policy.auditRetired ? { auditRetired: true } : {}),
					}
				: {}),
		},
	});
}
