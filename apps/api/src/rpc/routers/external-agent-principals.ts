import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
	deleteDescopeMcpServerClients,
} from "@tedix/auth/aih-client";
import { aihClientCredentialsTokenUrl } from "@tedix/auth/aih-token";
import { descopeIssuer } from "@tedix/auth/external-identity";
import { DESCOPE_MANAGEMENT_BASE_URL } from "@tedix/auth/types";
import { extractMcpApprovedScopeNames } from "../../services/descope-mcp-server-reconcile";
import { MCP_SCOPE_POLICY } from "@tedix/api-contract/utils/mcp-scope-catalog";
import { loadMcpServerRegistration } from "../../lib/provider-facts-cache";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import {
	listPendingExternalAgentProviderCleanup,
	finishExternalAgentProviderCleanup,
} from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { markExternalAgentMcpCredentialsReaped } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";
import {
	createExternalAgentPrincipal,
	disableExternalAgentPrincipal,
	rebindExternalAgentM2mCredential,
	renameExternalAgentPrincipal,
	setExternalAgentWorkManagement,
	setExternalAgentPrincipalStatus,
} from "@tedix/db/queries/external-agent-identity/principals";
import { ExternalAgentIdentityError } from "@tedix/db/queries/external-agent-identity/errors";
import {
	getExternalAgentPrincipal,
	getExternalAgentPrincipalByKey,
} from "@tedix/db/queries/external-agent-identity/principal-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	bindPrincipalIdentity,
	revokePrincipalIdentity,
} from "@tedix/db/queries/principal-identities";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireAihEnv } from "./descope-aih-env";
import { verifiedActiveUserMembership } from "./work-items-principal";
import { isLocalExternalAgentCredential } from "@tedix/auth/external-agent-credential";
import {
	authOs as authed,
	requireOrganization,
	rethrowIdentityError,
	requireGovernance,
	workloadAllowedScopes,
	resolveExternalAgentMcpClientScopes,
	requireHumanUser,
} from "./external-agent-identity-policy";
import { OWNER_HOST_PRINCIPAL_KEY_PREFIX } from "./owner-host-sessions";
import { resolveMcpCredentialTarget } from "./mcp-credential-selection";

/** The AIH client an `aih_m2m` principal was bound to at bootstrap. */
export function m2mBinding(principal: {
	credentialBindingType: string;
	credentialBindingId: string;
	metadata: Record<string, unknown>;
}): { clientRecordId: string; clientId: string; mcpServerId: string } | null {
	if (principal.credentialBindingType !== "aih_m2m") return null;
	const clientId = principal.metadata.aihClientId;
	const mcpServerId = principal.metadata.aihMcpServerId;
	if (typeof clientId !== "string" || typeof mcpServerId !== "string")
		return null;
	return {
		clientRecordId: principal.credentialBindingId,
		clientId,
		mcpServerId,
	};
}

const M2M_BINDING_TAG = "external-agent-binding";

const CONNECTION_SCOPES = new Set(
	Object.keys(MCP_SCOPE_POLICY.connectionScopes),
);

export const createPrincipal = authed.createPrincipal.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const actor = requireGovernance(context);
		if (input.key.toLowerCase().startsWith(OWNER_HOST_PRINCIPAL_KEY_PREFIX)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Principal keys starting with "${OWNER_HOST_PRINCIPAL_KEY_PREFIX}" are reserved for owner-host sessions`,
			);
		}
		if (input.credentialBindingType === "aih_m2m")
			return createM2mPrincipal(context, organizationId, actor, input);
		const credentialBindingId = input.credentialBindingId ?? "";
		if (
			!credentialBindingId.startsWith("repo:") ||
			workloadAllowedScopes(input.metadata).length === 0
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"GitHub Actions workload bindings require an exact repo subject and non-empty metadata.allowedScopes",
			);
		}
		try {
			return await createExternalAgentPrincipal(context.db, {
				id: crypto.randomUUID(),
				organizationId,
				key: input.key,
				displayName: input.displayName,
				credentialBindingType: input.credentialBindingType,
				credentialBindingId,
				createdByType: actor.type === "api_key" ? "api_key" : "user",
				createdById: actor.id,
				metadata:
					input.metadata === undefined
						? undefined
						: toJsonRecord(input.metadata),
				createdAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

/**
 * Bind a new principal to its own Descope AIH M2M client instead of an API
 * key. The client is limited to the MCP server the agent will use and to the
 * requested capability scopes, which also become the principal's ceiling. Its
 * client-credentials token authorizes only the session exchange: the gateway
 * never resolves it as a session, so it carries no tool or API authority.
 */
async function createM2mPrincipal(
	context: BaseContext,
	organizationId: string,
	actor: { type: string; id: string },
	input: {
		key: string;
		displayName: string;
		mcpServerUrl?: string;
		scopes?: string[];
		metadata?: Record<string, unknown>;
	},
) {
	if (!input.mcpServerUrl || !input.scopes?.length)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"An aih_m2m binding requires mcpServerUrl and scopes",
		);
	const aihEnv = requireAihEnv(context.env);
	const { mcpServerId, mcpServerUrl } = await resolveMcpCredentialTarget(
		context,
		organizationId,
		input.mcpServerUrl,
	);
	const mcpServer = await loadMcpServerRegistration(aihEnv, mcpServerId, {
		fresh: true,
	});
	// The approval is spent before this runs, so a refusal here leaves the
	// runner without an identity and asking again. Leave out connection scopes
	// the resource does not register; a session exchange drops them anyway.
	const registered = new Set(
		extractMcpApprovedScopeNames(mcpServer.approvedScopes),
	);
	const scopes = resolveExternalAgentMcpClientScopes(
		input.scopes.filter(
			(scope) => registered.has(scope) || !CONNECTION_SCOPES.has(scope),
		),
		mcpServer.approvedScopes,
	);
	const client = await createDescopeMcpServerClient(aihEnv, {
		forceAddAllAuthorizationInfo: true,
		mcpServerId,
		name: `External agent ${input.displayName} (binding)`,
		scopes,
		tags: [
			M2M_BINDING_TAG,
			`external-agent-org:${organizationId}`,
			`external-agent-principal-key:${input.key}`,
		],
	});
	const issuer = descopeIssuer(
		aihEnv.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_BASE_URL,
	);
	const bindingMetadata = {
		allowedScopes: scopes,
		aihClientId: client.clientId,
		aihMcpServerId: mcpServerId,
		aihMcpServerUrl: mcpServerUrl,
	};
	const bindIdentity = (principalId: string) =>
		bindPrincipalIdentity(context.db, {
			organizationId,
			principalType: "external_agent",
			principalId,
			provider: "descope",
			issuer,
			subject: client.clientId,
		});
	try {
		let principal: Awaited<ReturnType<typeof createExternalAgentPrincipal>>;
		let superseded: {
			clientRecordId: string;
			clientId: string;
			mcpServerId: string;
		} | null = null;
		{
			try {
				principal = await createExternalAgentPrincipal(context.db, {
					id: crypto.randomUUID(),
					organizationId,
					key: input.key,
					displayName: input.displayName,
					credentialBindingType: "aih_m2m",
					credentialBindingId: client.id,
					createdByType: actor.type === "api_key" ? "api_key" : "user",
					createdById: actor.id,
					metadata: {
						...(input.metadata === undefined
							? {}
							: toJsonRecord(input.metadata)),
						...bindingMetadata,
					},
					createdAt: new Date().toISOString(),
				});
			} catch (error) {
				// Re-enrollment: the key already belongs to an active aih_m2m
				// principal on this resource. Its once-only credential went to an
				// earlier run that may be gone, so the approved call rotates the
				// binding to the client just minted and returns its secret once.
				const reenrollable = await reenrollableM2mPrincipal(context.db, {
					organizationId,
					key: input.key,
					mcpServerUrl,
				});
				if (
					!(error instanceof ExternalAgentIdentityError) ||
					error.reason !== "binding_conflict" ||
					!reenrollable
				) {
					if (error instanceof ExternalAgentIdentityError)
						rethrowIdentityError(error);
					throw error;
				}
				const prior = m2mBinding(reenrollable)!;
				const rebound = await rebindExternalAgentM2mCredential(context.db, {
					organizationId,
					principalId: reenrollable.id,
					credentialBindingId: client.id,
					expectedCredentialBindingId: prior.clientRecordId,
					supersededMcpServerId: prior.mcpServerId,
					metadata: {
						...reenrollable.metadata,
						...bindingMetadata,
					},
					updatedAt: new Date().toISOString(),
				});
				if (!rebound) rethrowIdentityError(error);
				principal = rebound;
				superseded = prior;
			}
			await bindIdentity(principal.id);
		}
		if (superseded) {
			const { clientRecordId, mcpServerId } = superseded;
			const cleanupTarget = {
				organizationId,
				principalId: principal.id,
				clientRecordId,
				mcpServerId,
			};
			await revokePrincipalIdentity(context.db, {
				provider: "descope",
				issuer,
				subject: superseded.clientId,
			}).catch((error) => {
				console.warn(
					"Superseded external-agent binding identity revocation failed",
					{
						...cleanupTarget,
						exception: safeExceptionTopology(error),
					},
				);
			});
			try {
				await deleteDescopeMcpServerClient(aihEnv, {
					id: clientRecordId,
					mcpServerId,
				});
				await markExternalAgentMcpCredentialsReaped(context.db, {
					clientRecordIds: [clientRecordId],
					revokedAt: new Date().toISOString(),
				});
			} catch (error) {
				console.warn(
					"Superseded external-agent binding provider cleanup failed",
					{
						...cleanupTarget,
						exception: safeExceptionTopology(error),
					},
				);
			}
		}
		return {
			...principal,
			credential: {
				clientId: client.clientId,
				clientSecret: client.clientSecret,
				tokenUrl: aihClientCredentialsTokenUrl(aihEnv),
				resource: mcpServerUrl,
			},
		};
	} catch (error) {
		await deleteDescopeMcpServerClient(aihEnv, {
			id: client.id,
			mcpServerId,
		}).catch(() => undefined);
		await revokePrincipalIdentity(context.db, {
			provider: "descope",
			issuer,
			subject: client.clientId,
		}).catch(() => undefined);
		rethrowIdentityError(error);
	}
}

/** The existing principal a repeated aih_m2m enrollment may rotate onto. */
async function reenrollableM2mPrincipal(
	db: BaseContext["db"],
	params: { organizationId: string; key: string; mcpServerUrl: string },
) {
	const existing = await getExternalAgentPrincipalByKey(db, {
		organizationId: params.organizationId,
		key: params.key,
	});
	if (
		!existing ||
		existing.status !== "active" ||
		existing.credentialBindingType !== "aih_m2m" ||
		existing.metadata?.aihMcpServerUrl !== params.mcpServerUrl ||
		!m2mBinding(existing)
	)
		return null;
	return existing;
}

export const setPrincipalStatus = authed.setPrincipalStatus.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		try {
			return await setExternalAgentPrincipalStatus(context.db, {
				organizationId,
				principalId: input.principalId,
				status: input.status,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const disablePrincipal = authed.disablePrincipal.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		try {
			const params = { organizationId, principalId: input.principalId };
			const principal = await getExternalAgentPrincipal(context.db, params);
			await disableExternalAgentPrincipal(context.db, {
				...params,
				reason: input.reason,
				now: new Date().toISOString(),
			});
			// An M2M-bound principal's exchange client must stop minting bearers
			// the moment the principal is retired.
			const binding = principal ? m2mBinding(principal) : null;
			let bindingCleanupFailed = false;
			if (binding) {
				const aihEnv = requireAihEnv(context.env);
				await deleteDescopeMcpServerClient(aihEnv, {
					id: binding.clientRecordId,
					mcpServerId: binding.mcpServerId,
				}).catch(() => {
					bindingCleanupFailed = true;
				});
				await revokePrincipalIdentity(context.db, {
					provider: "descope",
					issuer: descopeIssuer(
						aihEnv.DESCOPE_PROJECT_ID,
						DESCOPE_MANAGEMENT_BASE_URL,
					),
					subject: binding.clientId,
				}).catch(() => undefined);
			}
			const pending = await listPendingExternalAgentProviderCleanup(
				context.db,
				params,
			);
			const groups = new Map<string, string[]>();
			for (const row of pending) {
				const ids = groups.get(row.mcpServerId) ?? [];
				ids.push(row.clientRecordId);
				groups.set(row.mcpServerId, ids);
			}
			let failed = bindingCleanupFailed;
			for (const [mcpServerId, ids] of groups) {
				for (let i = 0; i < ids.length; i += 100) {
					const chunk = ids.slice(i, i + 100);
					try {
						const remoteIds = chunk.filter(
							(id) => !isLocalExternalAgentCredential(id),
						);
						if (remoteIds.length)
							await deleteDescopeMcpServerClients(requireAihEnv(context.env), {
								mcpServerId,
								ids: remoteIds,
							});
						await markExternalAgentMcpCredentialsReaped(context.db, {
							clientRecordIds: chunk,
							revokedAt: new Date().toISOString(),
						});
					} catch {
						failed = true;
					}
				}
			}
			return await finishExternalAgentProviderCleanup(context.db, {
				...params,
				failed,
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const setWorkManagement = authed.setWorkManagement.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireHumanUser(context);
		const membership = await verifiedActiveUserMembership(
			context,
			organizationId,
			"owner/admin",
		);
		if (membership.role !== "owner" && membership.role !== "admin")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Work management grants require an active organization owner or admin",
			);
		if (
			input.grant &&
			"scope" in input.grant &&
			input.grant.scope === "project"
		) {
			const { getProjectByIdForOrganization } =
				await import("@tedix/db/queries/projects/crud");
			if (
				!(await getProjectByIdForOrganization(
					context.db,
					organizationId,
					input.grant.projectId,
				))
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Project not found in this organization",
				);
		}
		try {
			return await setExternalAgentWorkManagement(context.db, {
				organizationId,
				principalId: input.principalId,
				grant: input.grant,
				actorId: membership.userId,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

export const renamePrincipal = authed.renamePrincipal.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		try {
			return await renameExternalAgentPrincipal(context.db, {
				organizationId,
				principalId: input.principalId,
				displayName: input.displayName,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);
