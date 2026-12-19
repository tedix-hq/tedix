import { ORPCError } from "@orpc/server";
import { deleteDescopeMcpServerClients } from "@tedix/auth/aih-client";
import { organizationWorkStatePilot } from "../../services/organization-interactions";
import { forgetMcpServerClients } from "../../lib/provider-facts-cache";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import {
	endExternalAgentSession,
	recordExternalAgentKnowledgeDisposition,
} from "@tedix/db/queries/external-agent-identity/knowledge-lifecycle";
import { listActiveExternalAgentMcpCredentialsForSession } from "@tedix/db/queries/external-agent-identity/mcp-credential-reads";
import { revokeExternalAgentMcpCredential } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import {
	getOwnerUserExternalAgentPrincipal,
	OWNER_USER_BINDING_TYPE,
} from "@tedix/db/queries/external-agent-identity/owner-host-sessions";
import { createExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principals";
import { ExternalAgentIdentityError } from "@tedix/db/queries/external-agent-identity/errors";
import { openExternalAgentSession } from "@tedix/db/queries/external-agent-identity/sessions";
import { getExternalAgentSession } from "@tedix/db/queries/external-agent-identity/session-state";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireAihEnv } from "./descope-aih-env";
import { resolveCallerOwnerHostSession } from "./work-items-external-agent-session";
import { verifiedActiveUserMembership } from "./work-items-user-membership";
import { isLocalExternalAgentCredential } from "@tedix/auth/external-agent-credential";
import {
	authOs as authed,
	requireOrganization,
	rethrowIdentityError,
	requireGovernance,
	requireGatewayVerifiedSession,
	requireHumanUser,
} from "./external-agent-identity-policy";
import {
	invalidateMcpClientCache,
	deleteRevokedExternalAgentMcpClient,
} from "./mcp-credential-selection";

/** Reserved: only openOwnerHostSession mints principals with this key prefix. */
export const OWNER_HOST_PRINCIPAL_KEY_PREFIX = "owner-host-";

async function ownerHostPrincipalKey(userId: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(userId),
	);
	const hex = [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	return `${OWNER_HOST_PRINCIPAL_KEY_PREFIX}${hex.slice(0, 12)}`;
}

function ownerHostDisplayName(context: BaseContext): string {
	const claims = (context.user ?? {}) as Record<string, unknown>;
	const name = typeof claims.name === "string" ? claims.name.trim() : "";
	const email = typeof claims.email === "string" ? claims.email.trim() : "";
	const label = name || email.split("@")[0]?.trim() || "their owner";
	return `Plugin hosts of ${label}`.slice(0, 200);
}

/**
 * Get or create the caller's single owner_user principal. The binding is the
 * canonical user id from verified active membership; organization comes only
 * from authenticated context. A suspended or retired principal stays so.
 */
async function ensureOwnerHostPrincipal(
	context: BaseContext,
	organizationId: string,
	userId: string,
) {
	const existing = await getOwnerUserExternalAgentPrincipal(context.db, {
		organizationId,
		userId,
	});
	let principal = existing;
	if (!principal) {
		try {
			principal = await createExternalAgentPrincipal(context.db, {
				id: crypto.randomUUID(),
				organizationId,
				key: await ownerHostPrincipalKey(userId),
				displayName: ownerHostDisplayName(context),
				credentialBindingType: OWNER_USER_BINDING_TYPE,
				credentialBindingId: userId,
				createdByType: "user",
				createdById: userId,
				metadata: { ownerBound: true, source: "mcp-plugin" },
				createdAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	}
	if (principal.status !== "active") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Owner-host principal is ${principal.status}`,
		);
	}
	return principal;
}

export const openOwnerHostSession = authed.openOwnerHostSession.handler(
	async ({ input, context }) => {
		requireHumanUser(context);
		const organizationId = requireOrganization(context);
		const membership = await verifiedActiveUserMembership(
			context,
			organizationId,
			"active owner-host",
		);
		const externalSessionKey =
			input.externalSessionKey ?? `${input.harness}:${crypto.randomUUID()}`;
		if (!externalSessionKey.startsWith(`${input.harness}:`)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"externalSessionKey must be <harness>:<id> for the supplied harness",
			);
		}
		const principal = await ensureOwnerHostPrincipal(
			context,
			organizationId,
			membership.userId,
		);
		let session: Awaited<ReturnType<typeof openExternalAgentSession>>;
		try {
			session = await openExternalAgentSession(context.db, {
				id: crypto.randomUUID(),
				organizationId,
				principalId: principal.id,
				externalSessionKey,
				harness: input.harness,
				harnessVersion: input.harnessVersion,
				modelProvider: input.modelProvider,
				modelId: input.modelId,
				modelVersion: input.modelVersion,
				identitySource: "explicit",
				creditEligible: false,
				metadata: { ownerBound: true, source: "mcp-plugin" },
				startedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
		if (session.creditEligible) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Owner-host Agent-Session unexpectedly carries corroboration credit",
			);
		}
		return {
			session,
			principal: {
				id: principal.id,
				key: principal.key,
				displayName: principal.displayName,
			},
		};
	},
);

export const resolveOwnerHostSession = authed.resolveOwnerHostSession.handler(
	async ({ input, context }) => {
		requireHumanUser(context);
		let resolved:
			| Awaited<ReturnType<typeof resolveCallerOwnerHostSession>>
			| undefined;
		if (input.candidateOrganizationIds) {
			if (context.serviceBindingPrincipal !== "mcp-edge") {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Resolving across selected organizations requires the MCP gateway",
				);
			}
			for (const organizationId of new Set(input.candidateOrganizationIds)) {
				try {
					resolved = await resolveCallerOwnerHostSession(
						context,
						organizationId,
						input.sessionId,
					);
					break;
				} catch (error) {
					// Another selected organization may own the session.
					if (
						!(error instanceof ORPCError) ||
						(error.code !== ErrorCodes.UNAUTHORIZED &&
							error.code !== ErrorCodes.FORBIDDEN)
					) {
						throw error;
					}
				}
			}
			if (!resolved) {
				throw createError(
					ErrorCodes.UNAUTHORIZED,
					"No active owner-host Agent-Session of this user in the selected organizations",
				);
			}
		} else {
			const organizationId = requireOrganization(context);
			resolved = await resolveCallerOwnerHostSession(
				context,
				organizationId,
				input.sessionId,
			);
		}
		const { principal, session } = resolved;
		return {
			session,
			principal: {
				id: principal.id,
				key: principal.key,
				displayName: principal.displayName,
			},
		};
	},
);

export const endSession = authed.endSession.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const clientRecordId = requireGatewayVerifiedSession(context, input);
		try {
			const ended = await endExternalAgentSession(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				endedAt: new Date().toISOString(),
				zeroWorkDisposition: input.zeroWorkDisposition,
			});
			await organizationWorkStatePilot(
				context.env,
				organizationId,
			)?.organizationAgentSessionRecord({
				orgId: organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				state: "ended",
				now: ended.endedAt ?? new Date().toISOString(),
			});
			let revoked: Awaited<ReturnType<typeof revokeExternalAgentMcpCredential>>;
			try {
				revoked = await revokeExternalAgentMcpCredential(context.db, {
					organizationId,
					principalId: input.principalId,
					sessionId: input.sessionId,
					clientRecordId,
					revokedAt: new Date().toISOString(),
				});
			} catch (error) {
				if (
					!(error instanceof ExternalAgentIdentityError) ||
					error.reason !== "credential_not_found"
				) {
					throw error;
				}
				return ended;
			}
			const aihEnv =
				context.env.DESCOPE_PROJECT_ID && context.env.DESCOPE_MANAGEMENT_KEY
					? requireAihEnv(context.env)
					: null;
			forgetMcpServerClients(revoked.mcpServerId, clientRecordId);
			await deleteRevokedExternalAgentMcpClient(
				context,
				aihEnv,
				revoked.mcpServerId,
				clientRecordId,
			);
			await invalidateMcpClientCache(context.env, revoked.mcpServerId);
			return ended;
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const retireAbandonedSession = authed.retireAbandonedSession.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const actor = requireGovernance(context);
		const activeCredentials =
			await listActiveExternalAgentMcpCredentialsForSession(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
			});
		const aihEnv =
			context.env.DESCOPE_PROJECT_ID && context.env.DESCOPE_MANAGEMENT_KEY
				? requireAihEnv(context.env)
				: null;
		const retiredAt = new Date().toISOString();
		// Revoke first: a retry after a partial failure still finds it final.
		await organizationWorkStatePilot(
			context.env,
			organizationId,
		)?.organizationAgentSessionRevoke({
			orgId: organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			now: retiredAt,
		});
		let session: Awaited<ReturnType<typeof endExternalAgentSession>>;
		let alreadyEnded = false;
		try {
			const existingSession = await getExternalAgentSession(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
			});
			alreadyEnded = existingSession?.status === "ended";
			if (existingSession && existingSession.status === "ended") {
				// A prior self-teardown can end the session before its Descope delete or
				// D1 credential update completes. Governance recovery must remain able to
				// finish that partial cleanup instead of failing on the terminal session.
				session = existingSession;
			} else if (input.workDisposition) {
				await recordExternalAgentKnowledgeDisposition(context.db, {
					organizationId,
					principalId: input.principalId,
					sessionId: input.sessionId,
					disposition: {
						...input.workDisposition,
						recordedAt: retiredAt,
					},
				});
				session = await endExternalAgentSession(context.db, {
					organizationId,
					principalId: input.principalId,
					sessionId: input.sessionId,
					endedAt: retiredAt,
				});
			} else {
				session = await endExternalAgentSession(context.db, {
					organizationId,
					principalId: input.principalId,
					sessionId: input.sessionId,
					endedAt: retiredAt,
					zeroWorkDisposition: {
						idempotencyKey: `governed-retirement:${input.sessionId}`,
						reason: input.reason,
					},
				});
			}
			const credentialsByServer = Map.groupBy(
				activeCredentials,
				(credential) => credential.mcpServerId,
			);
			if (aihEnv) {
				for (const [mcpServerId, credentials] of credentialsByServer) {
					const ids = credentials
						.map((credential) => credential.clientRecordId)
						.filter((id) => !isLocalExternalAgentCredential(id));
					if (!ids.length) continue;
					await deleteDescopeMcpServerClients(aihEnv, {
						ids,
						mcpServerId,
					});
				}
			}
			for (const mcpServerId of credentialsByServer.keys()) {
				await invalidateMcpClientCache(context.env, mcpServerId);
			}
			for (const credential of activeCredentials) {
				await revokeExternalAgentMcpCredential(context.db, {
					organizationId,
					principalId: input.principalId,
					sessionId: input.sessionId,
					clientRecordId: credential.clientRecordId,
					revokedAt: retiredAt,
				});
			}
		} catch (error) {
			rethrowIdentityError(error);
		}
		await insertAuditEvent(context.db, {
			id: `external-agent-session-retired:${input.sessionId}`,
			organizationId,
			actorId: actor.id,
			actorType: actor.type,
			action: "external_agent.session.retired_abandoned",
			resourceType: "external_agent_session",
			resourceId: input.sessionId,
			metadata: {
				principalId: input.principalId,
				reason: input.reason,
				knowledgeDispositionType: alreadyEnded
					? "already_ended"
					: (input.workDisposition?.type ?? "zero_work"),
				retiredAt,
				revokedClientRecordIds: activeCredentials.map(
					(credential) => credential.clientRecordId,
				),
			},
			ignoreDuplicates: true,
		});
		return {
			session,
			revokedCredentialCount: activeCredentials.length,
		};
	},
);
