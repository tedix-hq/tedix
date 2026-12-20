import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { decodeTokenUnsafe, validateToken } from "@tedix/auth/jwt";
import { extractMcpApprovedScopeNames } from "../../services/descope-mcp-server-reconcile";
import { loadMcpServerRegistration } from "../../lib/provider-facts-cache";
import { verifyGithubActionsWorkloadToken } from "@tedix/auth/github-actions-workload";
import { WorkloadIdentityError } from "@tedix/auth/workload-oidc";
import {
	exchangeGithubActionsWorkloadToken,
	workloadFederationConfig,
	type FederatedWorkloadToken,
	issueExternalAgentWorkloadGrant,
	resolveFederatedWorkloadScopes,
} from "@tedix/auth/workload-identity";
import { createDbSession } from "@tedix/db/client";
import {
	findFederatedWorkloadCredential,
	resolveAuthorizedExternalAgentMcpSession,
} from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { recordVerifiedExternalAgentMcpExecution } from "@tedix/db/queries/external-agent-identity/mcp-executions";
import { getExternalAgentPrincipalById } from "@tedix/db/queries/external-agent-identity/principal-reads";
import { openExternalAgentSession } from "@tedix/db/queries/external-agent-identity/sessions";
import {
	consumeExternalAgentWorkloadToken,
	findExternalAgentWorkloadTokenUse,
} from "@tedix/db/queries/external-agent-identity/workload-tokens";
import { toJsonRecord } from "@tedix/db/utils/json";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import { hasTenantToolPolicyFenceInOrganization } from "@tedix/db/queries/tenant-tool-policy/policies";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { warmAgentSessionEntry } from "../../services/organization-interactions";
import { requireAihEnv } from "./descope-aih-env";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	authOs as authed,
	rethrowIdentityError,
	workloadAllowedScopes,
	rethrowWorkloadIdentityError,
} from "./external-agent-identity-policy";
import { m2mBinding } from "./external-agent-principal-payloads";

interface VerifiedWorkloadAssertion {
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
async function verifyM2mBindingToken(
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

export const authorizeWorkloadSession = authed.authorizeWorkloadSession.handler(
	async ({ input, context }) => {
		const principal = await getExternalAgentPrincipalById(
			context.db,
			input.principalId,
		);
		if (!principal) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"External-agent principal not found",
			);
		}
		const organizationId = principal.organizationId;
		if (input.organizationId !== organizationId) {
			throw createError(ErrorCodes.FORBIDDEN, "Organization is out of scope");
		}
		const warm = warmAgentSessionEntry(context.env, {
			orgId: organizationId,
			principalId: input.principalId,
		});
		if (warm) context.waitUntil?.(warm);
		const binding = m2mBinding(principal);
		if (
			principal.status !== "active" ||
			(principal.credentialBindingType !== "github_actions_oidc" && !binding)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"External-agent principal is not an active workload identity",
			);
		}

		let verified: VerifiedWorkloadAssertion;
		let federation: FederatedWorkloadToken | undefined;
		let scopes: string[];
		try {
			scopes = resolveFederatedWorkloadScopes(
				input.scopes,
				workloadAllowedScopes(principal.metadata),
			);
			const config = workloadFederationConfig(principal.metadata);
			if (binding) {
				verified = await verifyM2mBindingToken(
					context,
					input.subjectToken,
					binding,
				);
			} else if (config) {
				({ verified, federation } = await exchangeGithubActionsWorkloadToken(
					input.subjectToken,
					{
						...config,
						expectedSubject: principal.credentialBindingId,
						scopes,
					},
				));
			} else {
				verified = await verifyGithubActionsWorkloadToken(input.subjectToken, {
					expectedSubject: principal.credentialBindingId,
				});
			}
		} catch (error) {
			rethrowWorkloadIdentityError(error);
		}

		const now = new Date();
		let exchangeId = crypto.randomUUID();
		const consumed = await consumeExternalAgentWorkloadToken(context.db, {
			id: exchangeId,
			organizationId,
			principalId: input.principalId,
			issuer: verified.issuer,
			subject: verified.subject,
			audience: verified.audience,
			jti: verified.jti,
			externalSessionKey: input.externalSessionKey,
			tokenIssuedAt: new Date(verified.issuedAt * 1_000).toISOString(),
			tokenExpiresAt: new Date(verified.expiresAt * 1_000).toISOString(),
			consumedAt: now.toISOString(),
		});
		if (!consumed) {
			if (!binding) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Workload assertion was already consumed",
				);
			}
			// The binding client's bearer is reusable for its TTL — Descope
			// returns the same token to every holder of one client — so a consume
			// conflict here means a shared still-valid token, not a replayed
			// assertion. Link this session to the use the first exchange
			// recorded. Federated OIDC assertions stay single-use above.
			const prior = await findExternalAgentWorkloadTokenUse(context.db, {
				issuer: verified.issuer,
				jti: verified.jti,
			});
			if (
				!prior ||
				prior.organizationId !== organizationId ||
				prior.principalId !== input.principalId
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Workload assertion was already consumed",
				);
			}
			exchangeId = prior.id;
		}

		try {
			const session = await openExternalAgentSession(context.db, {
				id: crypto.randomUUID(),
				organizationId,
				principalId: input.principalId,
				externalSessionKey: input.externalSessionKey,
				harness: input.harness,
				harnessVersion: input.harnessVersion,
				modelProvider: input.modelProvider,
				modelId: input.modelId,
				modelVersion: input.modelVersion,
				identitySource: "explicit",
				metadata: {
					...(input.metadata === undefined ? {} : toJsonRecord(input.metadata)),
					workloadExchangeId: exchangeId,
					workloadIssuer: verified.issuer,
					workloadSubject: verified.subject,
				},
				startedAt: now.toISOString(),
			});
			const grantToken = await issueExternalAgentWorkloadGrant({
				federation,
				secret: context.env.SECRETS_MASTER_KEY,
				organizationId,
				principalId: input.principalId,
				sessionId: session.id,
				exchangeId,
				scopes,
				expiresAt: Math.min(
					verified.expiresAt,
					Math.floor(Date.now() / 1_000) + 60,
				),
			});
			console.log(
				JSON.stringify({
					event: "external_agent_workload_session_authorized",
					exchangeId,
					organizationId,
					principalId: input.principalId,
					sessionId: session.id,
				}),
			);
			return { session, grantToken };
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

// The private API overlay selects one organization for the guarded pilot.
function routeMcpAttributionToLogs(
	env: CloudflareEnv,
	organizationId: string,
): boolean {
	return (
		(env as { MCP_ATTRIBUTION_LOGS_PILOT_ORG?: string })
			.MCP_ATTRIBUTION_LOGS_PILOT_ORG === organizationId
	);
}

export const resolveFederatedSessionAuth =
	authed.resolveFederatedSessionAuth.handler(async ({ input, context }) => {
		if (context.authType !== "service-binding")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Federated resolution requires a trusted service binding",
			);
		const credential = await findFederatedWorkloadCredential(context.db, input);
		const resolved = credential
			? await resolveAuthorizedExternalAgentMcpSession(context.db, {
					...credential,
					now: new Date().toISOString(),
				})
			: null;
		const config = resolved
			? workloadFederationConfig(resolved.principal.metadata)
			: null;
		if (
			!resolved ||
			!config ||
			resolved.principal.credentialBindingType !== "github_actions_oidc" ||
			config.clientId !== input.clientId ||
			config.resource !== credential?.mcpServerUrl
		)
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"Federated workload session is inactive",
			);
		return {
			principal: resolved.principal,
			session: resolved.session,
			allowedScopes: workloadAllowedScopes(resolved.principal.metadata),
		};
	});

export const resolveSessionAuth = authed.resolveSessionAuth.handler(
	async ({ input, context }) => {
		if (context.authType !== "service-binding") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"External-agent session resolution requires a trusted service binding",
			);
		}
		const params = { ...input, now: new Date().toISOString() };
		const lookupStartedAt = performance.now();
		let resolved = await resolveAuthorizedExternalAgentMcpSession(
			context.db,
			params,
		);
		if (!resolved && isD1CoreStore(context.env) && context.env.DB) {
			// Replica lag must not deny a newly active session or credential.
			const primary = createDbSession(context.env.DB, null, "first-primary");
			resolved = await resolveAuthorizedExternalAgentMcpSession(
				primary.db,
				params,
			);
		}
		context.serverTiming?.push(
			`agent-session-lookup;dur=${(performance.now() - lookupStartedAt).toFixed(1)}`,
		);
		if (!resolved) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Active external-agent session not found",
			);
		}
		let credentialScopes = resolved.credential.scopes;
		if (input.clientRecordId.startsWith("session:")) {
			const scopeCheckStartedAt = performance.now();
			const server = await loadMcpServerRegistration(
				requireAihEnv(context.env),
				resolved.credential.mcpServerId,
				{ fresh: input.fresh === true },
			);
			const approved = new Set(
				extractMcpApprovedScopeNames(server.approvedScopes),
			);
			credentialScopes = (credentialScopes ?? []).filter((scope) =>
				approved.has(scope),
			);
			context.serverTiming?.push(
				`agent-session-scopes;dur=${(performance.now() - scopeCheckStartedAt).toFixed(1)}`,
			);
		}
		const organizationId = resolved.principal.organizationId;
		// Replica lag must not let a newly recorded policy look absent. An
		// unavailable read is omitted so the gateway still checks it at dispatch.
		const [connectGateway, tenantPolicyFenced] = await Promise.all([
			input.connectGateway
				? Promise.all([
						getOrganizationAggregatorGateways(context.db, [organizationId]),
						getOrganizationDescopeTenantId(context.db, organizationId),
					]).then(([gateways, descopeTenantId]) => {
						const slug = gateways.get(organizationId)?.slug;
						return slug && descopeTenantId ? { slug, descopeTenantId } : null;
					})
				: undefined,
			input.includeTenantPolicyPresence
				? hasTenantToolPolicyFenceInOrganization(
						isD1CoreStore(context.env) && context.env.DB
							? createDbSession(context.env.DB, null, "first-primary").db
							: context.db,
						organizationId,
					).catch(() => undefined)
				: undefined,
		]);
		return {
			principal: resolved.principal,
			session: resolved.session,
			credentialScopes,
			...(tenantPolicyFenced !== undefined ? { tenantPolicyFenced } : {}),
			...(connectGateway !== undefined ? { connectGateway } : {}),
		};
	},
);

export const recordVerifiedMcpExecution =
	authed.recordVerifiedMcpExecution.handler(async ({ input, context }) => {
		if (context.authType !== "service-binding") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Verified MCP attribution requires a trusted service binding",
			);
		}
		if (
			context.externalAgentPrincipalId !== input.principalId ||
			context.externalAgentSessionId !== input.sessionId ||
			context.externalAgentClientRecordId !== input.clientRecordId
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Verified MCP attribution must match the gateway caller identity",
			);
		}
		try {
			return await recordVerifiedExternalAgentMcpExecution(
				context.db,
				{
					id: crypto.randomUUID(),
					organizationId: input.organizationId,
					principalId: input.principalId,
					sessionId: input.sessionId,
					targetId: input.targetId,
					clientRecordId: input.clientRecordId,
					metadata:
						input.metadata === undefined
							? undefined
							: toJsonRecord(input.metadata),
					occurredAt: input.occurredAt,
					requestStartedAt: input.requestStartedAt,
				},
				routeMcpAttributionToLogs(context.env, input.organizationId),
			);
		} catch (error) {
			rethrowIdentityError(error);
		}
	});
