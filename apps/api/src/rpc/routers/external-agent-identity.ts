import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { implement, ORPCError } from "@orpc/server";
import { externalAgentIdentityContract } from "@tedix/api-contract/contracts/external-agent-identity";
import { parseTedixMcpAudience } from "@tedix/auth/aih-audiences";
import {
	aihClientCredentialsTokenUrl,
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
	deleteDescopeMcpServerClients,
	exchangeAihClientCredentials,
	getDescopeMcpServerClientSecret,
	searchDescopeMcpServerClients,
	type McpServerApprovedScopes,
	type McpServerClientRecord,
} from "@tedix/auth/aih-client";
import { descopeIssuer } from "@tedix/auth/principal-identity";
import {
	DESCOPE_MANAGEMENT_BASE_URL,
	extractJwtScopes,
} from "@tedix/auth/types";
import { decodeTokenUnsafe, validateToken } from "@tedix/auth/jwt";
import {
	assertAgentSessionEntry,
	organizationWorkStatePilot,
} from "../../services/organization-interactions";
import { extractMcpApprovedScopeNames } from "../../services/descope-mcp-server-reconcile";
import { MCP_SCOPE_POLICY } from "@tedix/api-contract/utils/mcp-scope-catalog";
import {
	forgetMcpServerClients,
	loadMcpServerRegistration,
	mcpServerClientsMark,
	rememberedMcpServerClients,
	rememberMcpServerClients,
} from "../../lib/provider-facts-cache";
import {
	exchangeGithubActionsWorkloadToken,
	federatedWorkloadCredentialId,
	workloadFederationConfig,
	type FederatedWorkloadToken,
	issueExternalAgentWorkloadGrant,
	resolveFederatedWorkloadScopes,
	verifyExternalAgentWorkloadGrant,
	verifyGithubActionsWorkloadToken,
	WorkloadIdentityError,
} from "@tedix/auth/workload-identity";
import { createDbSession } from "@tedix/db/client";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import {
	getExternalAgentContextualReputation,
	listExternalAgentReputationContexts,
} from "@tedix/db/queries/external-agent-identity/contextual-reputation";
import {
	endExternalAgentSession,
	listStaleExternalAgentKnowledgeSessions,
	recordExternalAgentKnowledgeCheckpoint,
	recordExternalAgentKnowledgeDisposition,
} from "@tedix/db/queries/external-agent-identity/knowledge-lifecycle";
import {
	acquireExternalAgentMcpIssuanceLease,
	listPendingExternalAgentProviderCleanup,
	finishExternalAgentProviderCleanup,
	markExternalAgentMcpCredentialsReaped,
	findFederatedWorkloadCredential,
	recordExternalAgentMcpCredential,
	listActiveExternalAgentMcpCredentials,
	listActiveExternalAgentMcpCredentialsForSession,
	refreshExternalAgentMcpCredentialUnderLease,
	recordExternalAgentMcpCredentialUnderLease,
	releaseExternalAgentMcpIssuanceLease,
	resolveAuthorizedExternalAgentMcpSession,
	revokeExternalAgentMcpCredential,
} from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { recordVerifiedExternalAgentMcpExecution } from "@tedix/db/queries/external-agent-identity/mcp-executions";
import {
	getOwnerUserExternalAgentPrincipal,
	OWNER_USER_BINDING_TYPE,
} from "@tedix/db/queries/external-agent-identity/owner-host-sessions";
import {
	createExternalAgentPrincipal,
	disableExternalAgentPrincipal,
	ExternalAgentIdentityError,
	getExternalAgentPrincipal,
	getExternalAgentPrincipalById,
	getExternalAgentPrincipalByKey,
	getExternalAgentPrincipalByCredential,
	listExternalAgentPrincipals,
	listExternalAgentPrincipalStatuses,
	listExternalAgentVerificationFixtures,
	rebindExternalAgentM2mCredential,
	renameExternalAgentPrincipal,
	setExternalAgentWorkManagement,
	setExternalAgentPrincipalStatus,
	setExternalAgentVerificationFixtureStatus,
} from "@tedix/db/queries/external-agent-identity/principals";
import {
	recordExternalAgentReviewEvidence,
	remediateExternalAgentReviewEvidence,
} from "@tedix/db/queries/external-agent-identity/review-evidence";
import {
	hasExternalAgentWorkAttempt,
	consumeExternalAgentExchangeBudget,
	listExternalAgentSessions,
	openExternalAgentSession,
	resolveActiveExternalAgentSession,
} from "@tedix/db/queries/external-agent-identity/sessions";
import { getExternalAgentSession } from "@tedix/db/queries/external-agent-identity/session-state";
import {
	consumeExternalAgentWorkloadToken,
	findExternalAgentWorkloadTokenUse,
} from "@tedix/db/queries/external-agent-identity/workload-tokens";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	bindPrincipalIdentity,
	revokePrincipalIdentity,
} from "@tedix/db/queries/principal-identities";
import { type BaseContext, createError, ErrorCodes, withAuth } from "../orpc";
import { requireAihEnv } from "./descope-aih-env";
import { resolveExternalAgentIssuancePath } from "../../services/external-agent-token-exchange-canary";
import {
	governanceAuthorityActor,
	hasEarnedDelegationGovernanceAuthority,
} from "./earned-delegation-access";
import {
	resolveCallerOwnerHostSession,
	verifiedActiveUserMembership,
} from "./work-items-principal";
import { exchangeToken } from "@tedix/auth/token-exchange";
import { isLocalExternalAgentCredential } from "@tedix/auth/external-agent-credential";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { MachineConnectionDO } from "../../services/machine-connection-do";

/** Reserved: only openOwnerHostSession mints principals with this key prefix. */
const OWNER_HOST_PRINCIPAL_KEY_PREFIX = "owner-host-";

const identityOs = implement(
	externalAgentIdentityContract,
).$context<BaseContext>();
const authed = identityOs.use(withAuth);

function requireOrganization(context: BaseContext, requested?: string): string {
	const organizationId =
		context.organizationId ?? context.apiKey?.organizationId;
	if (!organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization scope is required");
	}
	if (requested && requested !== organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization is out of scope");
	}
	return organizationId;
}

function rethrowIdentityError(error: unknown): never {
	if (!(error instanceof ExternalAgentIdentityError)) throw error;
	const code =
		error.reason === "principal_not_found" ||
		error.reason === "session_not_found" ||
		error.reason === "review_not_found"
			? ErrorCodes.NOT_FOUND
			: error.reason === "wrong_org"
				? ErrorCodes.FORBIDDEN
				: ErrorCodes.CONFLICT;
	throw createError(code, error.message);
}

function requireGovernance(context: BaseContext) {
	if (!hasEarnedDelegationGovernanceAuthority(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"External-agent principal governance requires owner/admin authority",
		);
	}
	const actor = governanceAuthorityActor(context);
	if (!actor) {
		throw createError(ErrorCodes.FORBIDDEN, "Governance actor is unavailable");
	}
	return actor;
}

/** The AIH client an `aih_m2m` principal was bound to at bootstrap. */
function m2mBinding(principal: {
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

function workloadAllowedScopes(metadata: unknown): string[] {
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
		return [];
	}
	const value = (metadata as Record<string, unknown>).allowedScopes;
	return Array.isArray(value)
		? value.filter((scope): scope is string => typeof scope === "string")
		: [];
}

function rethrowWorkloadIdentityError(error: unknown): never {
	if (!(error instanceof WorkloadIdentityError)) throw error;
	throw createError(ErrorCodes.UNAUTHORIZED, error.message);
}

const CONNECTION_SCOPES = new Set(
	Object.keys(MCP_SCOPE_POLICY.connectionScopes),
);

export function resolveExternalAgentMcpClientScopes(
	requestedScopes: string[],
	approvedScopes: McpServerApprovedScopes | null | undefined,
): string[] {
	const requested = [...new Set(requestedScopes)].sort();
	const approved = new Set(extractMcpApprovedScopeNames(approvedScopes));
	const unapproved = requested.filter((scope) => !approved.has(scope));
	if (unapproved.length > 0) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Requested MCP scopes are not approved by the target resource: ${unapproved.join(", ")}`,
		);
	}
	return requested;
}

function sameScopeSet(
	left: readonly string[],
	right: readonly string[],
): boolean {
	const normalizedLeft = [...new Set(left)].sort();
	const normalizedRight = [...new Set(right)].sort();
	return (
		normalizedLeft.length === normalizedRight.length &&
		normalizedLeft.every((scope, index) => scope === normalizedRight[index])
	);
}

/**
 * The leased path's reuse selector: an active credential row whose provider
 * client is verified, carries exactly one org, principal and session tag plus
 * every required tag, no tedi tag, and exactly the desired scopes.
 */
export function selectReusableExternalAgentMcpCredential<
	TCredential extends { clientRecordId: string },
>(
	activeCredentials: readonly TCredential[],
	registeredClients: ReadonlyArray<{
		id: string;
		status?: string | null;
		scopes?: string[] | null;
		tags?: string[] | null;
	}>,
	desiredScopes: readonly string[],
	requiredTags: readonly string[],
): TCredential | null {
	return (
		activeCredentials.find((credential) => {
			const registered = registeredClients.find(
				(candidate) => candidate.id === credential.clientRecordId,
			);
			if (!registered || registered.status !== "verified") return false;
			const tags = registered.tags ?? [];
			const identityPrefixes = [
				"external-agent-org:",
				"external-agent-principal:",
				"external-agent-session:",
			];
			return (
				requiredTags.every((tag) => tags.includes(tag)) &&
				identityPrefixes.every(
					(prefix) => tags.filter((tag) => tag.startsWith(prefix)).length === 1,
				) &&
				!tags.some((tag) => tag.startsWith("tedi:")) &&
				sameScopeSet(registered.scopes ?? [], desiredScopes)
			);
		}) ?? null
	);
}

async function resolveMcpCredentialTarget(
	context: BaseContext,
	organizationId: string,
	requestedUrl: string,
): Promise<{ mcpServerId: string; mcpServerUrl: string }> {
	let url: URL;
	try {
		url = new URL(requestedUrl);
	} catch {
		throw createError(ErrorCodes.BAD_REQUEST, "Invalid MCP server URL");
	}
	const parsedAudience = parseTedixMcpAudience(requestedUrl);
	if (
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password ||
		url.pathname !== "/mcp" ||
		url.search ||
		url.hash ||
		!parsedAudience
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"MCP server must be an HTTPS Tedix app URL ending in /mcp",
		);
	}
	const app = await getAppBySlugForOrg(
		context.db,
		parsedAudience.slug,
		organizationId,
	);
	if (!app) throw createError(ErrorCodes.NOT_FOUND, "MCP app not found");
	const metadata = getAppMetadataJson(app);
	const mcpServerId =
		typeof metadata?.mcpConfig?.descopeResourceId === "string"
			? metadata.mcpConfig.descopeResourceId
			: null;
	if (!mcpServerId) {
		throw createError(
			ErrorCodes.CONFLICT,
			"MCP app is missing a Descope AIH resource id",
		);
	}
	return {
		mcpServerId,
		mcpServerUrl: `https://${url.hostname.toLowerCase()}/mcp`,
	};
}

async function invalidateMcpClientCache(
	env: CloudflareEnv,
	mcpServerId: string,
): Promise<void> {
	if (!env.MCP_SERVICE) return;
	await env.MCP_SERVICE.fetch(
		new Request("https://internal/__internal/invalidate-scope-cache", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body: JSON.stringify({ mcpServerId }),
		}),
	).catch(() => undefined);
}

function requireGatewayVerifiedSession(
	context: BaseContext,
	input: { principalId: string; sessionId: string; clientRecordId?: string },
): string {
	const clientRecordId = context.externalAgentClientRecordId;
	if (
		context.authType !== "service-binding" ||
		context.externalAgentPrincipalId !== input.principalId ||
		context.externalAgentSessionId !== input.sessionId ||
		!clientRecordId ||
		(input.clientRecordId !== undefined &&
			clientRecordId !== input.clientRecordId)
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"External-agent lifecycle call must match the gateway-verified principal, session, and client",
		);
	}
	return clientRecordId;
}

async function requireKnowledgeWorkItem(
	context: BaseContext,
	organizationId: string,
	workItemId: string,
	principalId: string,
	sessionId: string,
): Promise<void> {
	const checkedOut = await hasExternalAgentWorkAttempt(context.db, {
		organizationId,
		workItemId,
		principalId,
		sessionId,
	});
	if (!checkedOut) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Knowledge lifecycle Work Item was not checked out by this external Agent-Session",
		);
	}
}

const createPrincipal = authed.createPrincipal.handler(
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
			await revokePrincipalIdentity(context.db, {
				provider: "descope",
				issuer,
				subject: superseded.clientId,
			}).catch(() => undefined);
			await deleteDescopeMcpServerClient(aihEnv, {
				id: superseded.clientRecordId,
				mcpServerId: superseded.mcpServerId,
			}).catch(() => undefined);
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

const setPrincipalStatus = authed.setPrincipalStatus.handler(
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

/**
 * A gateway-verified agent session. Verification fixtures are for agents that
 * check the Connected agents controls; people use the owner/admin procedures.
 */
function requireVerifyingAgent(context: BaseContext) {
	if (
		context.authType !== "service-binding" ||
		!context.externalAgentPrincipalId ||
		!context.externalAgentSessionId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Verification fixtures are available only to a verified agent session",
		);
	return {
		principalId: context.externalAgentPrincipalId,
		sessionId: context.externalAgentSessionId,
	};
}

const listVerificationFixtures = authed.listVerificationFixtures.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const agent = requireVerifyingAgent(context);
		const fixtures = await listExternalAgentVerificationFixtures(context.db, {
			organizationId,
		});
		return fixtures.filter((fixture) => fixture.id !== agent.principalId);
	},
);

const setVerificationFixtureStatus =
	authed.setVerificationFixtureStatus.handler(async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const agent = requireVerifyingAgent(context);
		try {
			return await setExternalAgentVerificationFixtureStatus(context.db, {
				organizationId,
				principalId: input.principalId,
				actorPrincipalId: agent.principalId,
				actorSessionId: agent.sessionId,
				status: input.status,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	});

const disablePrincipal = authed.disablePrincipal.handler(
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

const setWorkManagement = authed.setWorkManagement.handler(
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
				await import("@tedix/db/queries/projects");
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

const renamePrincipal = authed.renamePrincipal.handler(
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

function requireHumanUser(context: BaseContext): void {
	if (
		context.authType !== "user" ||
		typeof context.user?.sub !== "string" ||
		context.tediId ||
		context.externalAgentPrincipalId
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Owner-host Agent-Sessions require an authenticated human user",
		);
	}
}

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

const openOwnerHostSession = authed.openOwnerHostSession.handler(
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

const resolveOwnerHostSession = authed.resolveOwnerHostSession.handler(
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

const authorizeWorkloadSession = authed.authorizeWorkloadSession.handler(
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

const recordKnowledgeCheckpoint = authed.recordKnowledgeCheckpoint.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGatewayVerifiedSession(context, input);
		await requireKnowledgeWorkItem(
			context,
			organizationId,
			input.workItemId,
			input.principalId,
			input.sessionId,
		);
		try {
			return await recordExternalAgentKnowledgeCheckpoint(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				checkpoint: {
					idempotencyKey: input.idempotencyKey,
					workItemId: input.workItemId,
					summary: input.summary,
					evidenceRefs: input.evidenceRefs,
					artifactRef: input.artifactRef ?? null,
					recordedAt: new Date().toISOString(),
				},
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

const recordKnowledgeDisposition = authed.recordKnowledgeDisposition.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGatewayVerifiedSession(context, input);
		await requireKnowledgeWorkItem(
			context,
			organizationId,
			input.workItemId,
			input.principalId,
			input.sessionId,
		);
		const recordedAt = new Date().toISOString();
		try {
			return await recordExternalAgentKnowledgeDisposition(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				disposition: {
					type: "no_handoff",
					idempotencyKey: input.idempotencyKey,
					workItemId: input.workItemId,
					reason: input.reason,
					recordedAt,
				},
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

/**
 * Delete a revoked credential's Descope client and record that cleanup
 * finished. A failed delete leaves cleanup unfinished, so the hourly reaper
 * retries it instead of orphaning the client.
 */
async function deleteRevokedExternalAgentMcpClient(
	context: BaseContext,
	aihEnv: ReturnType<typeof requireAihEnv> | null,
	mcpServerId: string,
	clientRecordId: string,
): Promise<void> {
	if (!aihEnv && !isLocalExternalAgentCredential(clientRecordId)) return;
	try {
		if (aihEnv && !isLocalExternalAgentCredential(clientRecordId))
			await deleteDescopeMcpServerClient(aihEnv, {
				id: clientRecordId,
				mcpServerId,
			});
		await markExternalAgentMcpCredentialsReaped(context.db, {
			clientRecordIds: [clientRecordId],
			revokedAt: new Date().toISOString(),
		});
	} catch (error) {
		console.error(
			"[ExternalAgentIdentity] revoked MCP client cleanup left for the reaper",
			{ exception: safeExceptionTopology(error) },
		);
	}
}

const endSession = authed.endSession.handler(async ({ input, context }) => {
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
});

const retireAbandonedSession = authed.retireAbandonedSession.handler(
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

const recordReview = authed.recordReview.handler(async ({ input, context }) => {
	const organizationId = requireOrganization(context, input.organizationId);
	let reviewer:
		| {
				type: "external_agent";
				id: string;
				sessionId: string;
		  }
		| { type: "user" | "certification_service"; id: string };
	if (context.authType === "apikey" && context.apiKey?.id) {
		const external = await getExternalAgentPrincipalByCredential(context.db, {
			organizationId,
			credentialBindingId: context.apiKey.id,
		});
		if (external) {
			if (!input.reviewerSessionId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"External-agent reviewers must supply their active reviewerSessionId",
				);
			}
			reviewer = {
				type: "external_agent",
				id: external.id,
				sessionId: input.reviewerSessionId,
			};
		} else {
			const actor = requireGovernance(context);
			reviewer = { type: "certification_service", id: actor.id };
		}
	} else if (
		context.authType === "user" &&
		typeof context.user?.sub === "string"
	) {
		requireGovernance(context);
		if (input.reviewerSessionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Human reviewers cannot supply an external reviewer session",
			);
		}
		reviewer = { type: "user", id: context.user.sub };
	} else {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An accountable human, certification service, or external-agent principal is required",
		);
	}
	try {
		return await recordExternalAgentReviewEvidence(context.db, {
			id: crypto.randomUUID(),
			organizationId,
			executionAttributionId: input.executionAttributionId,
			reviewerPrincipalType: reviewer.type,
			reviewerPrincipalId: reviewer.id,
			reviewerSessionId:
				reviewer.type === "external_agent" ? reviewer.sessionId : undefined,
			context: {
				taskFamily: input.taskFamily,
				repositoryKey: input.repositoryKey,
				repositoryVersion: input.repositoryVersion,
				riskLevel: input.riskLevel,
				environment: input.environment,
			},
			outcome: input.outcome,
			score: input.score,
			policyViolationSeverity: input.policyViolationSeverity,
			reviewMethod: input.reviewMethod,
			evidenceRefs: input.evidenceRefs,
			occurredAt: new Date().toISOString(),
		});
	} catch (error) {
		rethrowIdentityError(error);
	}
});

const remediateReview = authed.remediateReview.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		const actor = requireGovernance(context);
		try {
			return await remediateExternalAgentReviewEvidence(context.db, {
				organizationId,
				reviewId: input.reviewId,
				evidenceRef: input.evidenceRef,
				resolvedByType: actor.type,
				resolvedById: actor.id,
				resolvedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

const getContextualReputation = authed.getContextualReputation.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		const principal = await getExternalAgentPrincipal(context.db, {
			organizationId,
			principalId: input.subjectPrincipalId,
		});
		if (!principal) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"External-agent principal not found",
			);
		}
		return getExternalAgentContextualReputation(context.db, {
			organizationId,
			subjectPrincipalId: principal.id,
			context: {
				taskFamily: input.taskFamily,
				repositoryKey: input.repositoryKey,
				repositoryVersion: input.repositoryVersion,
				riskLevel: input.riskLevel,
				environment: input.environment,
				harness: input.harness,
				harnessVersion: input.harnessVersion,
				modelProvider: input.modelProvider,
				modelId: input.modelId,
				modelVersion: input.modelVersion,
			},
			now: new Date().toISOString(),
			halfLifeDays: input.halfLifeDays,
		});
	},
);

const listReputationContexts = authed.listReputationContexts.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		const principal = await getExternalAgentPrincipal(context.db, {
			organizationId,
			principalId: input.subjectPrincipalId,
		});
		if (!principal) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"External-agent principal not found",
			);
		}
		return listExternalAgentReputationContexts(context.db, {
			organizationId,
			subjectPrincipalId: principal.id,
			limit: input.limit,
		});
	},
);

const resolveFederatedSessionAuth = authed.resolveFederatedSessionAuth.handler(
	async ({ input, context }) => {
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
	},
);

const resolveSessionAuth = authed.resolveSessionAuth.handler(
	async ({ input, context }) => {
		if (context.authType !== "service-binding") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"External-agent session resolution requires a trusted service binding",
			);
		}
		const params = { ...input, now: new Date().toISOString() };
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
		if (!resolved) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Active external-agent session not found",
			);
		}
		let credentialScopes = resolved.credential.scopes;
		if (input.clientRecordId.startsWith("session:")) {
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
		}
		return {
			principal: resolved.principal,
			session: resolved.session,
			credentialScopes,
		};
	},
);

const recordVerifiedMcpExecution = authed.recordVerifiedMcpExecution.handler(
	async ({ input, context }) => {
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
				},
				routeMcpAttributionToLogs(context.env, input.organizationId),
			);
		} catch (error) {
			rethrowIdentityError(error);
		}
	},
);

const issueMcpCredential = authed.issueMcpCredential.handler(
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
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"A workload grant from the session exchange is required",
		);
	},
);

function resolveIssuedMcpLifetime(expiresIn: number, issuedAt: Date) {
	// The provider token may outlive Tedix's credential; live authorization
	// checks the persisted deadline on every request.
	const expiresAtMs = issuedAt.getTime() + Math.min(expiresIn, 600) * 1_000;
	const remaining = Math.floor((expiresAtMs - Date.now()) / 1_000);
	if (remaining <= 0)
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"enrollment_expired: External-agent enrollment has expired",
			{ rejectionCode: "enrollment_expired" },
		);
	return {
		expiresAt: new Date(expiresAtMs).toISOString(),
		expiresIn: remaining,
	};
}

// Emit the start before awaiting: a canceled Worker cannot log a final duration.
// Cloudflare supplies request/trace IDs; never include arguments, results or errors.
async function measureMcpIssuancePhase<T>(
	phase: string,
	operation: () => Promise<T>,
): Promise<T> {
	const startedAt = Date.now();
	const emit = (status: "started" | "succeeded" | "failed") => {
		try {
			console.info({
				event: "external_agent_mcp_issuance_phase",
				phase,
				status,
				elapsedMs: Date.now() - startedAt,
			});
		} catch {
			// Logging must not change credential issuance or cleanup.
		}
	};
	emit("started");
	try {
		const result = await operation();
		emit("succeeded");
		return result;
	} catch (error) {
		emit("failed");
		throw error;
	}
}

async function issueMcpCredentialForOrganization(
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
) {
	const active = await measureMcpIssuancePhase(
		"resolveActiveExternalAgentSession",
		() =>
			resolveActiveExternalAgentSession(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
			}),
	);
	if (!active) {
		throw createError(ErrorCodes.NOT_FOUND, "Active session not found");
	}
	await assertAgentSessionEntry(context.env, {
		orgId: organizationId,
		principalId: input.principalId,
		sessionId: input.sessionId,
	});
	const allowed = await measureMcpIssuancePhase(
		"consumeExternalAgentExchangeBudget",
		() => {
			const nowMs = Date.now();
			const namespace = (
				context.env as {
					MACHINE_CONNECTIONS?: DurableObjectNamespace<MachineConnectionDO>;
				}
			).MACHINE_CONNECTIONS;
			if (!namespace) {
				return consumeExternalAgentExchangeBudget(context.db, {
					organizationId,
					principalId: input.principalId,
					nowMs,
				});
			}
			const counter = durableObjectStubByName(
				namespace,
				context.env,
				`external-agent-exchange:${JSON.stringify([organizationId, input.principalId])}`,
			);
			return counter.consumeExternalAgentExchange(
				organizationId,
				input.principalId,
				Math.floor(nowMs / 60_000),
			);
		},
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
	if (path === "leased")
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
			expiresAt: Math.floor(Date.parse(lifetime.expiresAt) / 1000),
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

/** Newest client-id rows searched one by one before giving up on reuse. */
const TARGETED_CLIENT_SEARCH_LIMIT = 8;
const TARGETED_CLIENT_SEARCH_CONCURRENCY = 4;

/**
 * Look up each client by its OAuth client id, a few at a time, stopping once
 * `done` accepts what was found. One failed lookup fails the whole search.
 */
async function searchExternalAgentMcpClientsByClientId(
	aihEnv: ReturnType<typeof requireAihEnv>,
	mcpServerId: string,
	clientIds: readonly string[],
	deadline: number,
	done: (found: McpServerClientRecord[]) => boolean,
): Promise<McpServerClientRecord[]> {
	const found: McpServerClientRecord[] = [];
	for (
		let i = 0;
		i < clientIds.length;
		i += TARGETED_CLIENT_SEARCH_CONCURRENCY
	) {
		const batch = await Promise.all(
			clientIds
				.slice(i, i + TARGETED_CLIENT_SEARCH_CONCURRENCY)
				.map((clientId) =>
					searchDescopeMcpServerClients(
						aihEnv,
						{ mcpServerId, clientId },
						{ deadline, timeoutMs: 3_000 },
					),
				),
		);
		for (const client of batch.flat())
			if (!found.some((known) => known.id === client.id)) found.push(client);
		if (done(found)) break;
	}
	return found;
}

/**
 * Delete clients a fresh client just replaced and revoke their rows. A failed
 * delete leaves the row active, so the hourly reaper removes it at expiry.
 */
async function supersedeDriftedExternalAgentMcpClients(
	context: BaseContext,
	aihEnv: ReturnType<typeof requireAihEnv>,
	input: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		mcpServerId: string;
		replacementClientRecordId: string;
		clientRecordIds: string[];
	},
): Promise<void> {
	const ids = input.clientRecordIds.filter(
		(id) => !isLocalExternalAgentCredential(id),
	);
	const outcome = { deleted: 0, revoked: 0, failed: false };
	try {
		await deleteDescopeMcpServerClients(aihEnv, {
			ids,
			mcpServerId: input.mcpServerId,
		});
		outcome.deleted = ids.length;
		for (const id of ids) forgetMcpServerClients(input.mcpServerId, id);
		outcome.revoked = await markExternalAgentMcpCredentialsReaped(context.db, {
			clientRecordIds: ids,
			revokedAt: new Date().toISOString(),
		});
	} catch (error) {
		outcome.failed = true;
		console.error(
			"[ExternalAgentIdentity] superseded MCP client cleanup failed",
			{
				exception: safeExceptionTopology(error),
			},
		);
	}
	console.warn(
		JSON.stringify({
			event: "external-agent-mcp-client-superseded",
			organizationId: input.organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			mcpServerId: input.mcpServerId,
			replacementClientRecordId: input.replacementClientRecordId,
			supersededClientRecordIds: ids,
			...outcome,
		}),
	);
}

/**
 * The leased provider path the token-exchange canary falls back to: one
 * Descope client per session and resource, reused while the provider still
 * verifies it, and minted or refreshed only under the issuance lease.
 */
async function issueLeasedProviderMcpCredential(
	context: BaseContext,
	aihEnv: ReturnType<typeof requireAihEnv>,
	active: NonNullable<
		Awaited<ReturnType<typeof resolveActiveExternalAgentSession>>
	>,
	input: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		mcpServerId: string;
		mcpServerUrl: string;
		clientName?: string;
		desiredScopes: string[];
		fresh: boolean;
	},
) {
	const { organizationId, mcpServerId, mcpServerUrl, desiredScopes, fresh } =
		input;
	const leaseOwnerToken = crypto.randomUUID();
	const leaseStartedAt = new Date();
	const leaseInput = {
		organizationId,
		principalId: input.principalId,
		sessionId: input.sessionId,
		mcpServerId,
		ownerToken: leaseOwnerToken,
	};
	const acquired = await measureMcpIssuancePhase(
		"acquireExternalAgentMcpIssuanceLease",
		() =>
			acquireExternalAgentMcpIssuanceLease(context.db, {
				...leaseInput,
				id: crypto.randomUUID(),
				now: leaseStartedAt.toISOString(),
				expiresAt: new Date(leaseStartedAt.getTime() + 120_000).toISOString(),
			}),
	);
	if (!acquired) {
		throw createError(
			ErrorCodes.CONFLICT,
			"MCP credential issuance is already in progress for this session and resource",
		);
	}
	let client: Awaited<ReturnType<typeof createDescopeMcpServerClient>> | null =
		null;
	let reusedClientRecordId: string | null = null;
	try {
		// Exchanged session bearers own no provider client and are never reused.
		const activeCredentials = (
			await measureMcpIssuancePhase(
				"listActiveExternalAgentMcpCredentials",
				() =>
					listActiveExternalAgentMcpCredentials(context.db, {
						organizationId,
						principalId: input.principalId,
						sessionId: input.sessionId,
						mcpServerId,
					}),
			)
		).filter(
			(credential) =>
				!isLocalExternalAgentCredential(credential.clientRecordId),
		);
		const identityTags = [
			"external-agent",
			`external-agent-org:${organizationId}`,
			`external-agent-principal:${input.principalId}`,
			`external-agent-session:${input.sessionId}`,
		];
		// A client the provider verified moments ago is reused without searching
		// again. Anything short of a reusable match searches, so a remembered
		// answer can never cause a new client to be minted.
		const activeClientIds = activeCredentials.map(
			(credential) => credential.clientRecordId,
		);
		let registeredClients = fresh
			? []
			: rememberedMcpServerClients(mcpServerId, activeClientIds);
		let reusable = selectReusableExternalAgentMcpCredential(
			activeCredentials,
			registeredClients,
			desiredScopes,
			identityTags,
		);
		// Rows that know their OAuth client id look up just those clients; only
		// rows minted before client ids were recorded fall back to the
		// server-wide list. Any failed search throws: never mint on one.
		let searchMode: "client_id" | "server" | "client_id+server" | null = null;
		if (!reusable && activeCredentials.length) {
			const mark = mcpServerClientsMark();
			// Both searches share the CLI's 30s exchange budget.
			const searchDeadline = Date.now() + 20_000;
			const targetedClientIds = activeCredentials
				.flatMap((credential) =>
					credential.clientId ? [credential.clientId] : [],
				)
				.slice(0, TARGETED_CLIENT_SEARCH_LIMIT);
			registeredClients = [];
			if (targetedClientIds.length) {
				searchMode = "client_id";
				registeredClients = await measureMcpIssuancePhase(
					"searchDescopeMcpServerClientsByClientId",
					() =>
						searchExternalAgentMcpClientsByClientId(
							aihEnv,
							mcpServerId,
							targetedClientIds,
							Math.min(Date.now() + 8_000, searchDeadline),
							(found) =>
								selectReusableExternalAgentMcpCredential(
									activeCredentials,
									found,
									desiredScopes,
									identityTags,
								) !== null,
						),
				);
				reusable = selectReusableExternalAgentMcpCredential(
					activeCredentials,
					registeredClients,
					desiredScopes,
					identityTags,
				);
			}
			if (
				!reusable &&
				activeCredentials.some((credential) => !credential.clientId)
			) {
				searchMode = searchMode ? "client_id+server" : "server";
				const serverClients = await measureMcpIssuancePhase(
					"searchDescopeMcpServerClients",
					() =>
						searchDescopeMcpServerClients(
							aihEnv,
							{ mcpServerId },
							{ deadline: searchDeadline, timeoutMs: 10_000 },
						),
				);
				const known = new Set(registeredClients.map((found) => found.id));
				registeredClients = [
					...registeredClients,
					...serverClients.filter((found) => !known.has(found.id)),
				];
			}
			if (!fresh)
				rememberMcpServerClients(
					mcpServerId,
					registeredClients,
					activeClientIds,
					mark,
				);
			reusable = selectReusableExternalAgentMcpCredential(
				activeCredentials,
				registeredClients,
				desiredScopes,
				identityTags,
			);
		}

		// A verified client of this session that was not reusable differs only
		// in scopes or tags. The client minted below replaces it.
		const driftedCredentials = reusable
			? []
			: activeCredentials.filter((credential) =>
					registeredClients.some(
						(candidate) =>
							candidate.id === credential.clientRecordId &&
							candidate.status === "verified",
					),
				);

		// The session already has active credentials but none were reusable, so
		// a fresh client is about to be minted: log why the newest was rejected.
		const newestActive = reusable ? undefined : activeCredentials[0];
		if (newestActive) {
			const registered = registeredClients.find(
				(candidate) => candidate.id === newestActive.clientRecordId,
			);
			console.warn(
				JSON.stringify({
					event: "external-agent-mcp-reuse-miss",
					organizationId,
					principalId: input.principalId,
					sessionId: input.sessionId,
					mcpServerId,
					activeCredentials: activeCredentials.length,
					registeredClients: registeredClients.length,
					searchMode,
					driftedClients: driftedCredentials.length,
					desiredScopes,
					newestClientRecordId: newestActive.clientRecordId,
					newestRegistered: Boolean(registered),
					newestStatus: registered?.status ?? null,
					newestScopesMatch: registered
						? sameScopeSet(registered.scopes ?? [], desiredScopes)
						: null,
					newestTags: registered?.tags ?? null,
				}),
			);
		}

		if (reusable) {
			reusedClientRecordId = reusable.clientRecordId;
			const secret = await measureMcpIssuancePhase(
				"getDescopeMcpServerClientSecret",
				() =>
					getDescopeMcpServerClientSecret(aihEnv, {
						id: reusable.clientRecordId,
						mcpServerId,
					}),
			);
			const registered = registeredClients.find(
				(candidate) => candidate.id === reusable.clientRecordId,
			);
			const clientId =
				registered?.clientId ?? registered?.client_id ?? reusable.clientId;
			if (!clientId)
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "Reusable AIH MCP client is missing its client id",
				});
			const token = await measureMcpIssuancePhase(
				"exchangeAihClientCredentials",
				() =>
					exchangeAihClientCredentials(
						{ DESCOPE_PROJECT_ID: aihEnv.DESCOPE_PROJECT_ID },
						mcpServerUrl,
						clientId,
						secret,
					),
			);
			const issuedAt = new Date();
			const lifetime = resolveIssuedMcpLifetime(token.expiresIn, issuedAt);
			await measureMcpIssuancePhase(
				"refreshExternalAgentMcpCredentialUnderLease",
				() =>
					refreshExternalAgentMcpCredentialUnderLease(context.db, {
						organizationId,
						principalId: input.principalId,
						sessionId: input.sessionId,
						clientRecordId: reusable.clientRecordId,
						clientId,
						mcpServerId,
						leaseOwnerToken,
						leaseNow: issuedAt.toISOString(),
						issuedAt: issuedAt.toISOString(),
						expiresAt: lifetime.expiresAt,
					}),
			);
			await measureMcpIssuancePhase("invalidateMcpClientCache", () =>
				invalidateMcpClientCache(context.env, mcpServerId),
			).catch((error) =>
				console.error(
					"[ExternalAgentIdentity] MCP client cache invalidation failed",
					{ exception: safeExceptionTopology(error) },
				),
			);
			return {
				accessToken: token.accessToken,
				clientRecordId: reusable.clientRecordId,
				expiresIn: lifetime.expiresIn,
				mcpServerUrl,
			};
		}

		client = await measureMcpIssuancePhase("createDescopeMcpServerClient", () =>
			createDescopeMcpServerClient(aihEnv, {
				forceAddAllAuthorizationInfo: true,
				mcpServerId,
				name:
					input.clientName ??
					`External agent ${active.principal.displayName} ${active.session.harness}`,
				scopes: desiredScopes,
				tags: identityTags,
			}),
		);
		const issuedClient = client;
		const token = await measureMcpIssuancePhase(
			"exchangeAihClientCredentials",
			() =>
				exchangeAihClientCredentials(
					{ DESCOPE_PROJECT_ID: aihEnv.DESCOPE_PROJECT_ID },
					mcpServerUrl,
					issuedClient.clientId,
					issuedClient.clientSecret,
				),
		);
		const issuedAt = new Date();
		const lifetime = resolveIssuedMcpLifetime(token.expiresIn, issuedAt);
		await measureMcpIssuancePhase("bindPrincipalIdentity", () =>
			bindPrincipalIdentity(context.db, {
				organizationId,
				principalType: "external_agent",
				principalId: input.principalId,
				provider: "descope",
				issuer: descopeIssuer(
					aihEnv.DESCOPE_PROJECT_ID,
					DESCOPE_MANAGEMENT_BASE_URL,
				),
				subject: issuedClient.clientId,
			}),
		);
		await measureMcpIssuancePhase(
			"recordExternalAgentMcpCredentialUnderLease",
			() =>
				recordExternalAgentMcpCredentialUnderLease(context.db, {
					id: crypto.randomUUID(),
					organizationId,
					principalId: input.principalId,
					sessionId: input.sessionId,
					clientRecordId: issuedClient.id,
					clientId: issuedClient.clientId,
					mcpServerId,
					mcpServerUrl,
					leaseOwnerToken,
					leaseNow: issuedAt.toISOString(),
					issuedAt: issuedAt.toISOString(),
					expiresAt: lifetime.expiresAt,
				}),
		);
		if (driftedCredentials.length) {
			const superseding = supersedeDriftedExternalAgentMcpClients(
				context,
				aihEnv,
				{
					organizationId,
					principalId: input.principalId,
					sessionId: input.sessionId,
					mcpServerId,
					replacementClientRecordId: issuedClient.id,
					clientRecordIds: driftedCredentials.map(
						(credential) => credential.clientRecordId,
					),
				},
			);
			if (context.waitUntil) context.waitUntil(superseding);
			else await superseding;
		}
		await measureMcpIssuancePhase("invalidateMcpClientCache", () =>
			invalidateMcpClientCache(context.env, mcpServerId),
		).catch((error) =>
			console.error(
				"[ExternalAgentIdentity] MCP client cache invalidation failed",
				{ exception: safeExceptionTopology(error) },
			),
		);
		return {
			accessToken: token.accessToken,
			clientRecordId: issuedClient.id,
			expiresIn: lifetime.expiresIn,
			mcpServerUrl,
		};
	} catch (error) {
		// The provider may have changed the client since it was remembered.
		if (reusedClientRecordId)
			forgetMcpServerClients(mcpServerId, reusedClientRecordId);
		if (client) {
			const failedClient = client;
			await measureMcpIssuancePhase("revokePrincipalIdentity", () =>
				revokePrincipalIdentity(context.db, {
					provider: "descope",
					issuer: descopeIssuer(
						aihEnv.DESCOPE_PROJECT_ID,
						DESCOPE_MANAGEMENT_BASE_URL,
					),
					subject: failedClient.clientId,
				}),
			).catch(() => undefined);
			await measureMcpIssuancePhase("deleteDescopeMcpServerClient", () =>
				deleteDescopeMcpServerClient(aihEnv, {
					id: failedClient.id,
					mcpServerId,
				}),
			).catch(() => {});
		}
		if (error instanceof ORPCError) {
			throw error;
		}
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			error instanceof Error
				? `External-agent MCP credential issuance failed: ${error.message}`
				: "External-agent MCP credential issuance failed",
		);
	} finally {
		await measureMcpIssuancePhase("releaseExternalAgentMcpIssuanceLease", () =>
			releaseExternalAgentMcpIssuanceLease(context.db, leaseInput),
		).catch((error) =>
			console.error(
				"[ExternalAgentIdentity] MCP issuance lease release failed",
				{ exception: safeExceptionTopology(error) },
			),
		);
	}
}

const revokeMcpCredential = authed.revokeMcpCredential.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGatewayVerifiedSession(context, input);
		let revoked: Awaited<ReturnType<typeof revokeExternalAgentMcpCredential>>;
		try {
			revoked = await revokeExternalAgentMcpCredential(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				clientRecordId: input.clientRecordId,
				revokedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
		const aihEnv =
			context.env.DESCOPE_PROJECT_ID && context.env.DESCOPE_MANAGEMENT_KEY
				? requireAihEnv(context.env)
				: null;
		forgetMcpServerClients(revoked.mcpServerId, input.clientRecordId);
		await deleteRevokedExternalAgentMcpClient(
			context,
			aihEnv,
			revoked.mcpServerId,
			input.clientRecordId,
		);
		await invalidateMcpClientCache(context.env, revoked.mcpServerId);
		return { success: true as const };
	},
);

const listPrincipals = authed.listPrincipals.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		return listExternalAgentPrincipals(context.db, {
			organizationId,
			limit: input.limit,
		});
	},
);

const listPrincipalStatusPage = authed.listPrincipalStatusPage.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		const rows = await listExternalAgentPrincipalStatuses(context.db, {
			organizationId,
			afterKey: input.afterKey,
			limit: input.limit + 1,
		});
		const items = rows.slice(0, input.limit);
		return {
			items,
			nextAfterKey:
				rows.length > input.limit ? (items.at(-1)?.key ?? null) : null,
		};
	},
);

const listSessions = authed.listSessions.handler(async ({ input, context }) => {
	const organizationId = requireOrganization(context, input.organizationId);
	requireGovernance(context);
	return listExternalAgentSessions(context.db, {
		organizationId,
		principalId: input.principalId,
		limit: input.limit,
	});
});

const listStaleKnowledgeSessions = authed.listStaleKnowledgeSessions.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGovernance(context);
		return listStaleExternalAgentKnowledgeSessions(context.db, {
			organizationId,
			staleBefore: input.staleBefore,
			limit: input.limit,
		});
	},
);

export const externalAgentIdentityContractRouter = identityOs.router({
	createPrincipal,
	setPrincipalStatus,
	listVerificationFixtures,
	setVerificationFixtureStatus,
	disablePrincipal,
	setWorkManagement,
	renamePrincipal,
	openOwnerHostSession,
	resolveOwnerHostSession,
	authorizeWorkloadSession,
	recordKnowledgeCheckpoint,
	recordKnowledgeDisposition,
	endSession,
	retireAbandonedSession,
	resolveSessionAuth,
	resolveFederatedSessionAuth,
	recordVerifiedMcpExecution,
	issueMcpCredential,
	revokeMcpCredential,
	recordReview,
	remediateReview,
	getContextualReputation,
	listReputationContexts,
	listPrincipals,
	listPrincipalStatusPage,
	listSessions,
	listStaleKnowledgeSessions,
});
