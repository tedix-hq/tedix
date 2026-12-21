import { verifyGithubActionsWorkloadToken } from "@tedix/auth/github-actions-workload";
import {
	exchangeGithubActionsWorkloadToken,
	workloadFederationConfig,
	type FederatedWorkloadToken,
	issueExternalAgentWorkloadGrant,
	resolveFederatedWorkloadScopes,
} from "@tedix/auth/workload-identity";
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
import { createError, ErrorCodes } from "../orpc";
import { warmAgentSessionEntry } from "../../services/organization-interactions";
import {
	authOs as authed,
	rethrowIdentityError,
	workloadAllowedScopes,
	rethrowWorkloadIdentityError,
} from "./external-agent-identity-policy";
import { m2mBinding } from "./external-agent-principal-payloads";
import {
	routeMcpAttributionToLogs,
	type VerifiedWorkloadAssertion,
	verifyM2mBindingToken,
} from "./external-agent-session-auth-helpers";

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
