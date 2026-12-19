import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { ORPCError } from "@orpc/server";
import {
	createDescopeMcpServerClient,
	deleteDescopeMcpServerClient,
	deleteDescopeMcpServerClients,
	getDescopeMcpServerClientSecret,
	searchDescopeMcpServerClients,
	type McpServerClientRecord,
} from "@tedix/auth/aih-client";
import { exchangeAihClientCredentials } from "@tedix/auth/aih-token";
import { descopeIssuer } from "@tedix/auth/external-identity";
import { DESCOPE_MANAGEMENT_BASE_URL } from "@tedix/auth/types";
import {
	forgetMcpServerClients,
	mcpServerClientsMark,
	rememberedMcpServerClients,
	rememberMcpServerClients,
} from "../../lib/provider-facts-cache";
import {
	acquireExternalAgentMcpIssuanceLease,
	refreshExternalAgentMcpCredentialUnderLease,
	recordExternalAgentMcpCredentialUnderLease,
	releaseExternalAgentMcpIssuanceLease,
} from "@tedix/db/queries/external-agent-identity/mcp-credential-leases";
import { markExternalAgentMcpCredentialsReaped } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";
import { listActiveExternalAgentMcpCredentials } from "@tedix/db/queries/external-agent-identity/mcp-credential-reads";
import type { resolveActiveExternalAgentSession } from "@tedix/db/queries/external-agent-identity/sessions";
import {
	bindPrincipalIdentity,
	revokePrincipalIdentity,
} from "@tedix/db/queries/principal-identities";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import type { requireAihEnv } from "./descope-aih-env";
import { isLocalExternalAgentCredential } from "@tedix/auth/external-agent-credential";
import {
	invalidateMcpClientCache,
	sameScopeSet,
	selectReusableExternalAgentMcpCredential,
} from "./mcp-credential-selection";

export function resolveIssuedMcpLifetime(expiresIn: number, issuedAt: Date) {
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
export async function measureMcpIssuancePhase<T>(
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
export async function issueLeasedProviderMcpCredential(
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
			const logCleanupFailure = (phase: string) => (cleanupError: unknown) =>
				console.error("[ExternalAgentIdentity] failed client cleanup", {
					phase,
					exception: safeExceptionTopology(cleanupError),
				});
			await measureMcpIssuancePhase("revokePrincipalIdentity", () =>
				revokePrincipalIdentity(context.db, {
					provider: "descope",
					issuer: descopeIssuer(
						aihEnv.DESCOPE_PROJECT_ID,
						DESCOPE_MANAGEMENT_BASE_URL,
					),
					subject: failedClient.clientId,
				}),
			).catch(logCleanupFailure("revokePrincipalIdentity"));
			await measureMcpIssuancePhase("deleteDescopeMcpServerClient", () =>
				deleteDescopeMcpServerClient(aihEnv, {
					id: failedClient.id,
					mcpServerId,
				}),
			).catch(logCleanupFailure("deleteDescopeMcpServerClient"));
		}
		if (error instanceof ORPCError) {
			throw error;
		}
		console.error("[ExternalAgentIdentity] MCP credential issuance failed", {
			exception: safeExceptionTopology(error),
		});
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"External-agent MCP credential issuance failed",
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
