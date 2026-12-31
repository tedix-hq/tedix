/**
 * MCP Credentials Router
 * Resolves auth headers for tedis connecting to MCP servers
 *
 * Auth: Service binding OR Tedi Auth (withTediAuth)
 * Hidden from MCP projection; not tagged REST, so not in the public OpenAPI spec
 *
 * Flow (V2):
 * 1. Tedi's plugin calls resolve() with tediId + serverUrl
 * 2. Router parses app slug from MCP subdomain URL
 * 3. Resolves the tedi's explicit app assignments (FGA operator relations)
 * 4. Decrypts the tedi's Descope AIH M2M client credentials for that MCP server
 * 5. Exchanges client credentials for a short-lived AIH access token
 * 6. Returns Authorization Bearer header with the AIH access token
 *
 * No V2 tedi JWT fallback — assigned app and peer tedi MCP servers fail closed
 * when AIH credentials are missing or invalid.
 */

import { implement } from "@orpc/server";
import { mcpCredentialsContract } from "@tedix/api-contract/contracts/mcp-credentials";
import { getManagementClient } from "@tedix/auth/client";
import {
	AppAssignmentCheckUnavailableError,
	getAssignedAppRoles,
	getAssignedAppRolesOrThrow,
} from "@tedix/auth/fga";
import { issueDelegatedMcpToken } from "@tedix/auth/delegated-mcp-token";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import { getCatalogAppByMcpEndpointHash } from "@tedix/db/queries/catalog/endpoint-normalization";
import { getAllTediSecrets } from "@tedix/db/queries/tedi-secrets";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { isCredentialFreeLocalDemo } from "../../lib/organization-mcp-gateway-local-demo";
import { appHasAihMcpResource } from "../../services/tedi-mcp-access";
import { requireTediRequestIdentity } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withTediAuth } from "../orpc-forwarded-identity";
import {
	getOrExchangeAihToken,
	resolveAihClientCredentials,
} from "./mcp-credential-aih";
import { evaluateExternalMcpCatalogGate } from "./mcp-credential-catalog-gate";
import {
	delegatedMcpScopes,
	matchesPersistedHomeDelegation,
} from "./mcp-credential-delegation";
import {
	issueLocalTediCredential,
	listLocalTediServers,
} from "./mcp-credential-local";
import { authorizeTediCredentialExchange } from "./mcp-credential-policy";
import {
	getMcpBaseDomain,
	resolveAppForServerUrl,
	resolveTediForServerUrl,
} from "./mcp-credential-server-target";

const SLOW_MCP_CREDENTIALS_CALL_MS = 5_000;

const os = implement(mcpCredentialsContract).$context<BaseContext>();

function hostFromUrl(value: string): string | null {
	try {
		return new URL(value).hostname;
	} catch {
		return null;
	}
}

function logSlowMcpCredentialsCall(
	context: BaseContext,
	event: {
		route: "listServers" | "resolve";
		startedAt: number;
		tediId: string;
		outcome: string;
		reason?: string;
		serverCount?: number;
		serverHost?: string | null;
		appSlug?: string | null;
		targetKind?: "app" | "tedi" | "unknown";
		headersReturned?: boolean;
	},
): void {
	const durationMs = Date.now() - event.startedAt;
	if (durationMs < SLOW_MCP_CREDENTIALS_CALL_MS) return;

	const { startedAt: _startedAt, ...details } = event;
	console.warn(
		`[McpCredentials] slow ${event.route}: ${JSON.stringify({
			...details,
			durationMs,
			authType: context.authType ?? null,
			contextTediId: context.tediId ?? null,
			organizationId: context.organizationId ?? null,
			cfRay: context.headers.get("cf-ray"),
			environment: context.env.ENVIRONMENT,
		})}`,
	);
}

export const listServers = os.listServers
	.use(withTediAuth)
	.handler(async ({ input, context }) => {
		const { tediId } = input;
		requireTediRequestIdentity(context, tediId);
		const startedAt = Date.now();
		let outcome = "ok";
		let reason: string | undefined;
		let serverCount = 0;
		try {
			const tedi = await getTediById(context.db, tediId);
			if (!tedi?.organizationId) {
				outcome = "empty";
				reason = "missing_tedi_or_org";
				return { servers: [] };
			}

			if (isCredentialFreeLocalDemo(context.env)) {
				const servers = await listLocalTediServers(context, tedi);
				serverCount = servers.length;
				return { servers };
			}

			if (!tedi.descopeUserId || !context.env.DESCOPE_MANAGEMENT_KEY) {
				outcome = "empty";
				reason = !tedi.descopeUserId
					? "missing_descope_user"
					: "missing_descope_management_key";
				return { servers: [] };
			}

			const orgApps = await getAppsByOrganization(
				context.db,
				tedi.organizationId,
			);
			const mgmt = getManagementClient(context.env);
			const appIds = orgApps.filter((app) => app.slug).map((app) => app.id);
			let assignedRoles: Awaited<ReturnType<typeof getAssignedAppRolesOrThrow>>;
			try {
				assignedRoles = await getAssignedAppRolesOrThrow(
					mgmt,
					tedi.descopeUserId,
					appIds,
				);
			} catch (error) {
				if (!(error instanceof AppAssignmentCheckUnavailableError)) throw error;
				// An empty list would replace a warm tedi's last-known-good servers;
				// a retryable 503 lets the runtime keep them or retry its cold sync.
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"App assignments could not be checked; retry shortly",
				);
			}
			const assignedSet = new Set(Object.keys(assignedRoles));
			const filteredApps = orgApps.filter(
				// resolve() can only mint a bearer for an app MCP server when
				// mcpConfig.descopeResourceId names its Descope AIH resource.
				// Catalog connection-provider proxies and aggregate surfaces
				// carry FGA assignments but no standalone MCP resource, so
				// advertising them here only produces
				// missing_descope_aih_resource failures on every connect.
				(app) =>
					app.slug && assignedSet.has(app.id) && appHasAihMcpResource(app),
			);

			const baseDomain = getMcpBaseDomain({
				ENVIRONMENT: context.env.ENVIRONMENT,
				MCP_URL: context.env.MCP_URL,
			});
			const servers: Array<{
				serverId: string;
				url: string;
				name: string;
				transport: "streamable-http";
				authRequired: boolean;
			}> = filteredApps.map((app) => ({
				serverId: app.slug,
				url: `https://${app.slug}.mcp.${baseDomain}/mcp`,
				name: app.name,
				transport: "streamable-http" as const,
				authRequired: true,
			}));

			serverCount = servers.length;
			return { servers };
		} catch (error) {
			outcome = "error";
			reason = error instanceof Error ? error.message : String(error);
			throw error;
		} finally {
			logSlowMcpCredentialsCall(context, {
				route: "listServers",
				startedAt,
				tediId,
				outcome,
				reason,
				serverCount,
			});
		}
	});

export const resolve = os.resolve
	.use(withTediAuth)
	.handler(async ({ input, context }) => {
		const { tediId, serverUrl, delegatedTurn } = input;
		requireTediRequestIdentity(context, tediId);
		const startedAt = Date.now();
		let appSlugForLog: string | null = null;
		let targetKind: "app" | "tedi" | "unknown" = "unknown";
		const finish = <T>(
			result: T,
			updates: {
				outcome?: string;
				reason?: string;
				headersReturned?: boolean;
			} = {},
		): T => {
			logSlowMcpCredentialsCall(context, {
				route: "resolve",
				startedAt,
				tediId,
				outcome: updates.outcome ?? "ok",
				reason: updates.reason,
				serverHost: hostFromUrl(serverUrl),
				appSlug: appSlugForLog,
				targetKind,
				headersReturned: updates.headersReturned ?? false,
			});
			return result;
		};
		const headerTediId =
			context.headers.get("X-Tedix-Tedi-Id") ??
			context.headers.get("x-tedix-tedi-id");
		if (headerTediId && headerTediId !== tediId) {
			return finish(
				{
					headers: {} as Record<string, string>,
					isOperator: false,
					appSlug: null as string | null,
					expiresAt: null as number | null,
				},
				{ outcome: "empty", reason: "header_tedi_mismatch" },
			);
		}

		const emptyResult = {
			headers: {} as Record<string, string>,
			isOperator: false,
			appSlug: null as string | null,
			expiresAt: null as number | null,
		};

		// A supervised child keeps to the path below, which refuses it here: it
		// must never get a credential without its Home run's limits.
		if (isCredentialFreeLocalDemo(context.env) && !delegatedTurn) {
			const tedi = await getTediById(context.db, tediId);
			const credential =
				tedi && (await issueLocalTediCredential(context, tedi, serverUrl));
			return finish(credential ?? emptyResult, {
				outcome: credential ? "ok" : "empty",
				reason: credential ? undefined : "no_local_assignment",
				headersReturned: Boolean(credential),
			});
		}

		let resolvedApp: Awaited<ReturnType<typeof resolveAppForServerUrl>>;
		let resolvedTedi: Awaited<ReturnType<typeof resolveTediForServerUrl>>;
		try {
			// Try to resolve as an app MCP server (*.mcp.{domain})
			resolvedApp = await resolveAppForServerUrl(context, serverUrl);
			// Try to resolve as a tedi MCP server (*.tedi.{domain})
			resolvedTedi = resolvedApp
				? null
				: await resolveTediForServerUrl(context, serverUrl);
		} catch (error) {
			// A failed lookup is not an unknown server: returning empty headers
			// would let the tedi connect without credentials.
			finish(null, {
				outcome: "error",
				reason: `server_lookup_failed:${error instanceof Error ? error.message : String(error)}`,
			});
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"MCP server lookup failed; retry shortly",
			);
		}
		targetKind = resolvedApp ? "app" : resolvedTedi ? "tedi" : "unknown";

		if (!resolvedApp && !resolvedTedi) {
			// Catalog-allowlist gate (ADR decisions/tedi-client-oauth-cimd.md):
			// a tedi-initiated connection to an external MCP server must resolve
			// to an app_catalog row before any credentials are resolved or
			// issued. No row → typed fail-closed refusal, never a direct
			// connection. Tedix-internal hosts bypass the gate.
			const gate = await evaluateExternalMcpCatalogGate(
				serverUrl,
				async (hash) => {
					const catalogApp = await getCatalogAppByMcpEndpointHash(
						context.db,
						hash,
					);
					return catalogApp?.id ?? null;
				},
			);
			if (gate.kind === "refused") {
				console.warn(
					`[McpCredentials] Catalog gate refused external MCP endpoint: reason=${gate.refusal.reason} tedi=${tediId} endpoint=${gate.refusal.endpoint}`,
				);
				return finish(
					{ ...emptyResult, catalogRefused: gate.refusal },
					{
						outcome: "refused",
						reason: `catalog_refused:${gate.refusal.reason}`,
					},
				);
			}
			// Catalog-listed external endpoints pass the gate; credential
			// issuance for them (vault lookup / connectionRequired) lands in
			// later ADR phases, so the resolved output is unchanged today.
			return finish(emptyResult, {
				outcome: "empty",
				reason:
					gate.kind === "allowed"
						? "external_catalog_app_no_credential_path"
						: "unrecognized_server",
			});
		}

		const appSlug = resolvedApp?.slug ?? resolvedTedi?.slug ?? null;
		appSlugForLog = appSlug;
		const entityOrgId =
			resolvedApp?.organizationId ?? resolvedTedi?.organizationId ?? "";
		const requestingTedi = await getTediById(context.db, tediId);
		const credentialDecision = authorizeTediCredentialExchange({
			requestedTediId: tediId,
			authenticatedTediId: context.tediId,
			authenticatedDescopeUserId: context.descopeUserId,
			authenticatedOrganizationId: context.organizationId,
			// App MCP servers are authorized by explicit FGA assignment below.
			// Keep the org-match guard for peer tedi MCP servers, where there is
			// no app assignment relation to prove cross-org intent.
			targetOrganizationId: resolvedTedi?.organizationId,
			tedi: requestingTedi,
		});
		if (!credentialDecision.ok) {
			console.warn(
				`[McpCredentials] Credential exchange denied: ${credentialDecision.reason} tedi=${tediId} server=${serverUrl}`,
			);
			return finish(
				{ ...emptyResult, appSlug },
				{
					outcome: "empty",
					reason: `credential_denied:${credentialDecision.reason}`,
				},
			);
		}

		// A supervised child never receives the reusable, full-profile AIH bearer.
		// Verify the exact tuple against Home's persisted dispatch and the FGA app
		// assignment below; caller-provided run/work ids alone confer nothing.
		if (
			delegatedTurn &&
			(!resolvedApp || !requestingTedi || !requestingTedi.organizationId)
		) {
			return finish(
				{ ...emptyResult, appSlug },
				{ outcome: "empty", reason: "delegated_target_mismatch" },
			);
		}

		let resolvedAppRole: "operator" | "observer" | null = null;
		if (resolvedApp) {
			if (!context.env.DESCOPE_MANAGEMENT_KEY) {
				console.error("[McpCredentials] Missing DESCOPE_MANAGEMENT_KEY");
				return finish(
					{ ...emptyResult, appSlug },
					{ outcome: "empty", reason: "missing_descope_management_key" },
				);
			}
			const mgmtClient = getManagementClient(context.env);
			const roles = await getAssignedAppRoles(
				mgmtClient,
				credentialDecision.descopeUserId,
				[resolvedApp.id],
			);
			resolvedAppRole = roles[resolvedApp.id] ?? null;
			if (!resolvedAppRole) {
				return finish(
					{ ...emptyResult, appSlug },
					{ outcome: "empty", reason: "missing_app_role" },
				);
			}
		}

		if (delegatedTurn) {
			const home = await getKernelRuntimeRun(context.db, {
				id: delegatedTurn.homeRunId,
				organizationId: requestingTedi!.organizationId,
			});
			if (
				!home ||
				!matchesPersistedHomeDelegation(home, {
					tediId,
					runId: delegatedTurn.runId,
					workItemId: delegatedTurn.workItemId,
				})
			) {
				return finish(
					{ ...emptyResult, appSlug },
					{ outcome: "empty", reason: "delegated_home_mismatch" },
				);
			}
			const secret = context.env.PLATFORM_SERVICE_TOKEN;
			if (!secret)
				return finish(
					{ ...emptyResult, appSlug },
					{ outcome: "empty", reason: "delegated_signer_unavailable" },
				);
			const parsedUrl = new URL(serverUrl);
			if (
				parsedUrl.protocol !== "https:" ||
				parsedUrl.pathname !== "/mcp" ||
				parsedUrl.search ||
				parsedUrl.hash
			) {
				return finish(
					{ ...emptyResult, appSlug },
					{ outcome: "empty", reason: "delegated_audience_invalid" },
				);
			}
			const audience =
				resolvedApp!.mcpConfig?.authMode === "proxy-target"
					? resolvedApp!.mcpConfig.expectedAudience
					: `${parsedUrl.origin}/mcp`;
			if (typeof audience !== "string" || !audience)
				return finish(
					{ ...emptyResult, appSlug },
					{ outcome: "empty", reason: "delegated_audience_missing" },
				);
			const scopes = delegatedMcpScopes(
				requestingTedi!.mcpCapabilityProfile,
				requestingTedi!.toolPolicy,
			);
			const issued = await issueDelegatedMcpToken({
				secret,
				audience,
				runId: delegatedTurn.runId,
				homeRunId: delegatedTurn.homeRunId,
				workItemId: delegatedTurn.workItemId,
				tediId,
				organizationId: requestingTedi!.organizationId,
				scopes,
			});
			return finish(
				{
					headers: { Authorization: `Bearer ${issued.token}` },
					isOperator: resolvedAppRole === "operator",
					appSlug,
					expiresAt: issued.expiresAt,
				},
				{ headersReturned: true },
			);
		}

		// --- M2M AIH fast path: assigned entity with a descopeMcpResourceId ---
		// Works for: app MCP servers (operator or observer FGA assignment), per-tedi
		// MCP servers (AIH-only peer auth).
		const mcpServerId = resolvedApp
			? (resolvedApp.mcpConfig?.descopeResourceId as string | undefined)
			: (resolvedTedi?.descopeMcpResourceId ?? undefined);

		if (mcpServerId) {
			try {
				const masterKey = context.env.SECRETS_MASTER_KEY;
				if (!masterKey) {
					console.error(
						"[McpCredentials] Missing SECRETS_MASTER_KEY for AIH credential resolution",
					);
					return finish(
						{ ...emptyResult, appSlug },
						{ outcome: "empty", reason: "missing_secrets_master_key" },
					);
				}

				const secrets = await getAllTediSecrets(context.db, tediId);
				const credentials = await resolveAihClientCredentials({
					masterKey,
					tediId,
					secrets,
					appSlug,
					mcpServerId,
				});
				if (credentials) {
					const { clientId, clientSecret, credentialVersion } = credentials;
					const now = Date.now();
					const result = await getOrExchangeAihToken({
						context,
						tediId,
						mcpServerId,
						serverUrl,
						clientId,
						clientSecret,
						credentialVersion,
						now,
					});
					return finish(
						{
							headers: {
								Authorization: `Bearer ${result.token}`,
								"X-Tedix-Org-Id": entityOrgId,
								"X-Tedix-Tedi-Id": tediId,
							} as Record<string, string>,
							isOperator: resolvedAppRole === "operator",
							appSlug,
							// Cache comparisons use milliseconds; the credential wire contract uses Unix seconds.
							expiresAt: Math.floor(result.expiresAt / 1000),
						},
						{ headersReturned: true },
					);
				}
				console.error(
					`[McpCredentials] Missing AIH client credentials for tedi=${tediId} server=${appSlug ?? mcpServerId}`,
				);
				return finish(
					{ ...emptyResult, appSlug },
					{ outcome: "empty", reason: "missing_aih_client_credentials" },
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(
					"[McpCredentials] M2M AIH token exchange failed:",
					message,
				);
				return finish(
					{ ...emptyResult, appSlug },
					{ outcome: "empty", reason: `aih_exchange_failed:${message}` },
				);
			}
		}

		console.error(
			`[McpCredentials] Target MCP server has no Descope AIH resource id — tedi=${tediId} server=${serverUrl}`,
		);
		return finish(
			{ ...emptyResult, appSlug },
			{ outcome: "empty", reason: "missing_descope_aih_resource" },
		);
	});

export const mcpCredentialsContractRouter = os.router({
	listServers,
	resolve,
});
