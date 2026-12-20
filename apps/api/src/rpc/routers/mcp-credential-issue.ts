import { extractJwtScopes } from "@tedix/auth/types";
import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { assertAgentSessionEntry } from "../../services/organization-interactions";
import { extractMcpApprovedScopeNames } from "../../services/descope-mcp-server-reconcile";
import { loadMcpServerRegistration } from "../../lib/provider-facts-cache";
import { WorkloadIdentityError } from "@tedix/auth/workload-oidc";
import {
	federatedWorkloadCredentialId,
	workloadFederationConfig,
	type FederatedWorkloadToken,
	resolveFederatedWorkloadScopes,
	verifyExternalAgentWorkloadGrant,
} from "@tedix/auth/workload-identity";
import { recordExternalAgentMcpCredential } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { resolveActiveExternalAgentSession } from "@tedix/db/queries/external-agent-identity/sessions";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireAihEnv } from "./descope-aih-env";
import { resolveExternalAgentIssuancePath } from "../../services/external-agent-token-exchange-canary";
import { exchangeToken } from "@tedix/auth/token-exchange";
import { EXTERNAL_AGENT_SESSION_BEARER_HEADER } from "@tedix/api-contract/contracts/external-agent-credential-schemas";
import {
	authOs as authed,
	workloadAllowedScopes,
	rethrowWorkloadIdentityError,
	resolveExternalAgentMcpClientScopes,
} from "./external-agent-identity-policy";
import { resolveMcpCredentialTarget } from "./mcp-credential-selection";
import {
	issueLeasedProviderMcpCredential,
	measureMcpIssuancePhase,
	resolveIssuedMcpLifetime,
} from "./leased-provider-mcp-credential";
import {
	consumeExchangeBudget,
	resolveSessionBearerRetarget,
} from "./mcp-credential-issue-gates";

export const issueMcpCredential = authed.issueMcpCredential.handler(
	async ({ input, context }) => {
		const workloadGrant = context.headers.get(
			"X-Tedix-External-Agent-Workload-Grant",
		);
		if (context.authType === "service-binding" && workloadGrant) {
			try {
				const grant = await verifyExternalAgentWorkloadGrant(workloadGrant, {
					secret: context.env.SECRETS_MASTER_KEY,
					principalId: input.principalId,
					sessionId: input.sessionId,
				});
				const organizationId = grant.organizationId;
				if (input.organizationId !== organizationId) {
					throw new WorkloadIdentityError(
						"Workload grant organization does not match the request",
						"subject_mismatch",
					);
				}
				resolveFederatedWorkloadScopes(input.scopes, grant.scopes);
				return await issueMcpCredentialForOrganization(
					input,
					context,
					organizationId,
					grant.federation,
				);
			} catch (error) {
				rethrowWorkloadIdentityError(error);
			}
		}
		const sessionBearer = context.headers.get(
			EXTERNAL_AGENT_SESSION_BEARER_HEADER,
		);
		if (context.authType === "service-binding" && sessionBearer) {
			// An audience change keeps the bearer's subject and actor and never
			// outlives the presented bearer.
			const { organizationId, notAfter } = await resolveSessionBearerRetarget(
				input,
				context,
				sessionBearer,
			);
			return issueMcpCredentialForOrganization(
				input,
				context,
				organizationId,
				undefined,
				{ notAfter },
			);
		}
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"A workload grant from the session exchange is required",
		);
	},
);

export async function issueMcpCredentialForOrganization(
	input: {
		organizationId?: string;
		principalId: string;
		sessionId: string;
		scopes: string[];
		mcpServerUrl: string;
		clientName?: string;
	},
	context: BaseContext,
	organizationId: string,
	federation?: FederatedWorkloadToken,
	/** An audience change: the new bearer must expire by this Unix time. */
	retarget?: { notAfter: number },
) {
	// Both gates are reads; run them together so the organization store's
	// round trip does not wait behind the core lookup. Neither may be skipped.
	const [activeResult, entryResult] = await Promise.allSettled([
		measureMcpIssuancePhase("resolveActiveExternalAgentSession", () =>
			resolveActiveExternalAgentSession(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
			}),
		),
		measureMcpIssuancePhase("assertAgentSessionEntry", () =>
			assertAgentSessionEntry(context.env, {
				orgId: organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
			}),
		),
	]);
	if (activeResult.status === "rejected") throw activeResult.reason;
	const active = activeResult.value;
	if (!active) {
		throw createError(ErrorCodes.NOT_FOUND, "Active session not found");
	}
	if (entryResult.status === "rejected") throw entryResult.reason;
	const allowed = await measureMcpIssuancePhase(
		"consumeExternalAgentExchangeBudget",
		() => consumeExchangeBudget(context, organizationId, input.principalId),
	);
	if (!allowed) {
		throw createError(
			ErrorCodes.TOO_MANY_REQUESTS,
			"External-agent exchange rate limit exceeded",
		);
	}

	const aihEnv = requireAihEnv(context.env);
	const { mcpServerId, mcpServerUrl } = await measureMcpIssuancePhase(
		"resolveMcpCredentialTarget",
		() =>
			resolveMcpCredentialTarget(context, organizationId, input.mcpServerUrl),
	);
	const config = workloadFederationConfig(active.principal.metadata);
	// Platform administration always asks the provider; everything else may use
	// a registration the provider confirmed in the last few seconds.
	const fresh = input.scopes.includes("platform:admin");
	if (federation || config) {
		if (
			!federation ||
			!config ||
			federation.clientId !== config.clientId ||
			federation.resource !== config.resource ||
			federation.resource !== mcpServerUrl
		)
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"Federated workload resource binding mismatch",
			);
		resolveFederatedWorkloadScopes(
			input.scopes,
			workloadAllowedScopes(active.principal.metadata),
		);
		// The grant bounds the request; the bearer must not contain a wider scope set.
		const tokenPayload = decodeTokenUnsafe(federation.accessToken);
		if (!tokenPayload)
			throw createError(ErrorCodes.UNAUTHORIZED, "Invalid federated bearer");
		const tokenScopes = extractJwtScopes(tokenPayload);
		resolveFederatedWorkloadScopes(tokenScopes, input.scopes);
		const server = await measureMcpIssuancePhase(
			"loadMcpServerRegistration",
			() =>
				loadMcpServerRegistration(aihEnv, mcpServerId, {
					fresh,
				}),
		);
		resolveExternalAgentMcpClientScopes(tokenScopes, server.approvedScopes);
		const now = new Date();
		const expiresIn = Math.floor(federation.expiresAt - now.getTime() / 1000);
		if (expiresIn <= 0)
			throw createError(ErrorCodes.UNAUTHORIZED, "Federated token expired");
		const clientRecordId = await measureMcpIssuancePhase(
			"federatedWorkloadCredentialId",
			() => federatedWorkloadCredentialId(federation.accessToken),
		);
		await measureMcpIssuancePhase("recordExternalAgentMcpCredential", () =>
			recordExternalAgentMcpCredential(context.db, {
				id: crypto.randomUUID(),
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				clientRecordId,
				mcpServerId,
				mcpServerUrl,
				issuedAt: now.toISOString(),
				expiresAt: new Date(federation.expiresAt * 1000).toISOString(),
			}),
		);
		console.log(
			JSON.stringify({
				event: "external_agent_workload_credential_issued",
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				clientRecordId,
				mcpServerId,
			}),
		);
		return {
			accessToken: federation.accessToken,
			clientRecordId,
			expiresIn,
			mcpServerUrl,
		};
	}
	const server = await loadMcpServerRegistration(aihEnv, mcpServerId, {
		fresh,
	});
	// Enrollment can outlive resource approvals. Mint only their intersection;
	// an existing federated bearer above must still pass the strict scope check.
	const approved = new Set(extractMcpApprovedScopeNames(server.approvedScopes));
	const approvedRequestedScopes = input.scopes.filter((scope) =>
		approved.has(scope),
	);
	const scopes = resolveExternalAgentMcpClientScopes(
		approvedRequestedScopes.length > 0 ? approvedRequestedScopes : input.scopes,
		server.approvedScopes,
	);
	const path = resolveExternalAgentIssuancePath(
		context.env,
		organizationId,
		input.principalId,
	);
	// One line per issuance lets a canary window count each path's volume
	// against the createDescopeMcpServerClient phase.
	console.info({
		event: "external_agent_mcp_issuance_path",
		path,
		organizationId,
		principalId: input.principalId,
		sessionId: input.sessionId,
		mcpServerId,
	});
	if (path === "leased" && !retarget)
		return issueLeasedProviderMcpCredential(context, aihEnv, active, {
			organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			mcpServerId,
			mcpServerUrl,
			clientName: input.clientName,
			desiredScopes: scopes,
			fresh,
		});
	const issuedAt = new Date();
	const lifetime = resolveIssuedMcpLifetime(300, issuedAt);
	const exchanged = await exchangeToken({
		subject: {
			sub: `external-agent-session:${input.sessionId}`,
			organizationId,
			scopes,
			expiresAt: Math.min(
				Math.floor(Date.parse(lifetime.expiresAt) / 1000),
				retarget?.notAfter ?? Number.POSITIVE_INFINITY,
			),
		},
		actor: `external-agent:${input.principalId}`,
		audience: mcpServerUrl,
		allowedAudiences: [mcpServerUrl],
		requestedScopes: scopes,
		consentedScopes: scopes,
		actorEntitlement: scopes,
		secret: context.env.PLATFORM_SERVICE_TOKEN,
	});
	const clientRecordId = `session:${exchanged.claims.jti}`;
	// A conditional insert rechecks session, principal and enrollment after signing.
	// The bearer is returned only after its independent revocation row is durable.
	await recordExternalAgentMcpCredential(context.db, {
		id: crypto.randomUUID(),
		organizationId,
		principalId: input.principalId,
		sessionId: input.sessionId,
		clientRecordId,
		scopes,
		mcpServerId,
		mcpServerUrl,
		issuedAt: issuedAt.toISOString(),
		expiresAt: new Date(exchanged.claims.expiresAt * 1000).toISOString(),
	});
	return {
		accessToken: exchanged.token,
		clientRecordId,
		expiresIn: exchanged.response.expires_in,
		mcpServerUrl,
	};
}
