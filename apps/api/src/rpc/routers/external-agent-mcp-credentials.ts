import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { ORPCError } from "@orpc/server";
import { parseTedixMcpAudience } from "@tedix/auth/aih-audiences";
import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
	deleteDescopeMcpServerClients,
	exchangeAihClientCredentials,
	getDescopeMcpServerClientSecret,
	searchDescopeMcpServerClients,
	type McpServerClientRecord,
} from "@tedix/auth/aih-client";
import { descopeIssuer } from "@tedix/auth/principal-identity";
import {
	DESCOPE_MANAGEMENT_BASE_URL,
	extractJwtScopes,
} from "@tedix/auth/types";
import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { assertAgentSessionEntry } from "../../services/organization-interactions";
import { extractMcpApprovedScopeNames } from "../../services/descope-mcp-server-reconcile";
import {
	forgetMcpServerClients,
	loadMcpServerRegistration,
	mcpServerClientsMark,
	rememberedMcpServerClients,
	rememberMcpServerClients,
} from "../../lib/provider-facts-cache";
import {
	federatedWorkloadCredentialId,
	workloadFederationConfig,
	type FederatedWorkloadToken,
	resolveFederatedWorkloadScopes,
	verifyExternalAgentWorkloadGrant,
	WorkloadIdentityError,
} from "@tedix/auth/workload-identity";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import {
	acquireExternalAgentMcpIssuanceLease,
	refreshExternalAgentMcpCredentialUnderLease,
	recordExternalAgentMcpCredentialUnderLease,
	releaseExternalAgentMcpIssuanceLease,
} from "@tedix/db/queries/external-agent-identity/mcp-credential-leases";
import { markExternalAgentMcpCredentialsReaped } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";
import {
	recordExternalAgentMcpCredential,
	revokeExternalAgentMcpCredential,
} from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { listActiveExternalAgentMcpCredentials } from "@tedix/db/queries/external-agent-identity/mcp-credential-reads";
import {
	consumeExternalAgentExchangeBudget,
	resolveActiveExternalAgentSession,
} from "@tedix/db/queries/external-agent-identity/sessions";
import {
	bindPrincipalIdentity,
	revokePrincipalIdentity,
} from "@tedix/db/queries/principal-identities";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireAihEnv } from "./descope-aih-env";
import { resolveExternalAgentIssuancePath } from "../../services/external-agent-token-exchange-canary";
import { exchangeToken } from "@tedix/auth/token-exchange";
import { isLocalExternalAgentCredential } from "@tedix/auth/external-agent-credential";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { MachineConnectionDO } from "../../services/machine-connection-do";
import {
	authOs as authed,
	requireOrganization,
	rethrowIdentityError,
	workloadAllowedScopes,
	rethrowWorkloadIdentityError,
	resolveExternalAgentMcpClientScopes,
	requireGatewayVerifiedSession,
} from "./external-agent-identity-policy";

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

export async function resolveMcpCredentialTarget(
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

export async function invalidateMcpClientCache(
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

/**
 * Delete a revoked credential's Descope client and record that cleanup
 * finished. A failed delete leaves cleanup unfinished, so the hourly reaper
 * retries it instead of orphaning the client.
 */
export async function deleteRevokedExternalAgentMcpClient(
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

export const revokeMcpCredential = authed.revokeMcpCredential.handler(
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
