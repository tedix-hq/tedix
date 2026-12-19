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
import {
	recordExternalAgentMcpCredential,
	resolveAuthorizedExternalAgentMcpSession,
} from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import {
	consumeExternalAgentExchangeBudget,
	resolveActiveExternalAgentSession,
} from "@tedix/db/queries/external-agent-identity/sessions";
import {
	type BaseContext,
	createError,
	createUnavailableError,
	ErrorCodes,
} from "../orpc";
import { requireAihEnv } from "./descope-aih-env";
import { resolveExternalAgentIssuancePath } from "../../services/external-agent-token-exchange-canary";
import {
	exchangeToken,
	verifyExchangedToken,
} from "@tedix/auth/token-exchange";
import { parseTedixMcpAudience } from "@tedix/auth/aih-audiences";
import { EXTERNAL_AGENT_SESSION_BEARER_HEADER } from "@tedix/api-contract/contracts/external-agent-credential-schemas";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { MachineConnectionDO } from "../../services/machine-connection-do";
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
		if (context.authType === "service-binding" && sessionBearer)
			return issueMcpCredentialFromSessionBearer(input, context, sessionBearer);
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"A workload grant from the session exchange is required",
		);
	},
);

/**
 * Exchange a valid session bearer for one bound to another Tedix MCP
 * resource. The presented bearer must still verify for its own audience and
 * its credential row must be live; the new bearer keeps the same subject and
 * actor, narrows scopes and never outlives the presented one.
 */
async function issueMcpCredentialFromSessionBearer(
	input: Parameters<typeof issueMcpCredentialForOrganization>[0],
	context: BaseContext,
	bearer: string,
) {
	const audience = decodeTokenUnsafe(bearer)?.aud;
	let claims: Awaited<ReturnType<typeof verifyExchangedToken>>;
	try {
		if (typeof audience !== "string" || !parseTedixMcpAudience(audience))
			throw new Error("Invalid audience");
		claims = await verifyExchangedToken(bearer, {
			secret: context.env.PLATFORM_SERVICE_TOKEN,
			audience,
		});
	} catch {
		throw createError(ErrorCodes.UNAUTHORIZED, "Invalid session bearer");
	}
	if (
		claims.sub !== `external-agent-session:${input.sessionId}` ||
		claims.act.sub !== `external-agent:${input.principalId}` ||
		claims.act.act ||
		(input.organizationId && input.organizationId !== claims.organizationId)
	)
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Session bearer is for another session",
		);
	if (!input.scopes.every((scope) => claims.scopes.includes(scope)))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Requested scopes exceed the session bearer",
		);
	const live = await resolveAuthorizedExternalAgentMcpSession(context.db, {
		organizationId: claims.organizationId,
		principalId: input.principalId,
		sessionId: input.sessionId,
		clientRecordId: `session:${claims.jti}`,
		now: new Date().toISOString(),
	});
	if (!live)
		throw createError(ErrorCodes.UNAUTHORIZED, "Session bearer is revoked");
	return issueMcpCredentialForOrganization(
		input,
		context,
		claims.organizationId,
		undefined,
		{ notAfter: claims.expiresAt },
	);
}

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

/**
 * Spend one exchange from this minute's budget. A failed counter call is
 * retried once on a fresh stub, then charged to the shared table directly:
 * that table already holds any minute the counter reserved, so the fallback
 * still fails closed. A store outage becomes a retryable 503, not a 500.
 */
async function consumeExchangeBudget(
	context: BaseContext,
	organizationId: string,
	principalId: string,
): Promise<boolean> {
	const nowMs = Date.now();
	const namespace = (
		context.env as {
			MACHINE_CONNECTIONS?: DurableObjectNamespace<MachineConnectionDO>;
		}
	).MACHINE_CONNECTIONS;
	if (namespace) {
		const name = `external-agent-exchange:${JSON.stringify([organizationId, principalId])}`;
		for (let attempt = 1; attempt <= 2; attempt++) {
			try {
				return await durableObjectStubByName(
					namespace,
					context.env,
					name,
				).consumeExternalAgentExchange(
					organizationId,
					principalId,
					Math.floor(nowMs / 60_000),
				);
			} catch {
				console.warn({
					event: "external_agent_exchange_counter_failed",
					organizationId,
					principalId,
					attempt,
				});
			}
		}
	}
	try {
		return await consumeExternalAgentExchangeBudget(context.db, {
			organizationId,
			principalId,
			nowMs,
		});
	} catch {
		throw createUnavailableError(
			"external_agent_exchange_budget_unavailable",
			"The exchange rate limit is temporarily unavailable; retry shortly",
		);
	}
}
