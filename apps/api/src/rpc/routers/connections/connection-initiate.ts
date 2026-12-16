import { getDescopeManagement } from "../../../lib/descope-management";
import { decodeTokenUnsafe, isTokenExpired } from "@tedix/auth/jwt";
import {
	buildCimdAuthorizationUrl,
	generatePkceVerifier,
	sealOutboundMcpOAuthState,
} from "@tedix/auth/oauth-cimd-state";
import {
	TEDIX_OUTBOUND_MCP_OAUTH_CLIENT_ID,
	TEDIX_OUTBOUND_MCP_OAUTH_REDIRECT_URI,
} from "@tedix/auth/oauth-client-registration";
import { AUTHZ, userHoldsPermission } from "../../orpc-authorization";
import {
	type BaseContext,
	ErrorCodes,
	createError,
	createUnavailableError,
} from "../../orpc";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	buildConnectionProviderMaps,
	getConnectionProviderById,
	listConnectionProviders,
} from "@tedix/db/queries/connection-providers";
import {
	type ConnectionToken,
	fetchConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import { listUserConnectedAppIds } from "@tedix/auth/connection-token-uploads";
import { getAdaptiveConnectUrl } from "@tedix/auth/connection-providers";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { requireOrgId } from "../../org-scope";
import { assertConnectReturnUrl } from "./outbound-oauth-settle";
import { authedOs } from "./policy-resolution";
import {
	requireUserId,
	resolveAdaptiveConnectUserToken,
	resolveConnectionConsentScopes,
} from "./connection-tenant-resolution";
import {
	collectReferencedProviders,
	loadExistingStaticOAuthProvider,
} from "./provider-registration";
import { runTokenChecks } from "./token-checks";
import { getUrlParam, mapConnectionRecord } from "./url-and-scopes";

/**
 * List the authenticated user's active connections.
 *
 * Loads all Descope outbound apps and checks tenant/user tokens a few at a
 * time. An app whose check failed is listed in `unchecked`, never as absent.
 * API-key providers are stored in Descope Token Vault through the user/tenant
 * API-key upload endpoints; project-specific credentials are represented by
 * project-specific outbound app IDs.
 */
export const getUserConnections = authedOs.getUserConnections
	.use(AUTHZ.appsRead)
	.handler(async ({ context }: { context: BaseContext }) => {
		const orgId = requireOrgId(context);
		const userId = context.user?.sub;
		// Without a sign-in provider (Tedix on this Mac) no account can be connected.
		const client = getDescopeManagement(context.env);
		if (!client) return { data: [] };
		const [appsResponse, org, providers] = await Promise.all([
			client.management.outboundApplication
				.loadAllApplications()
				.catch((error: unknown) => {
					console.error("[Connections] Failed to load outbound applications", {
						exception: safeExceptionTopology(error),
					});
					throw createUnavailableError(
						"descope_applications_unavailable",
						"Connections could not be verified; retry shortly",
					);
				}),
			getOrganizationById(context.db, orgId),
			listConnectionProviders(context.db),
		]);
		const { byDescopeAppId: providerMap } =
			buildConnectionProviderMaps(providers);
		if (!appsResponse.ok || !appsResponse.data) {
			throw createUnavailableError(
				"descope_applications_unavailable",
				"Connections could not be verified; retry shortly",
			);
		}
		const apps = appsResponse.data;
		const descopeTenantId = org?.descopeTenantId;
		const connections: ReturnType<typeof mapConnectionRecord>[] = [];
		const unchecked: {
			appId: string;
			providerName: string;
			tokenScope: "tenant" | "user";
		}[] = [];

		// Check Descope tokens, a few at a time: tenant-scoped + user-scoped.
		// User-scope checks ONLY run for providers that actually support user
		// scope (OAuth, or registry-overridden) — otherwise we surface stale
		// API-key tokens that snuck in before scope validation tightened, which
		// then mislead Tedix OS into showing personal "connections" for
		// providers that should be tenant-only. Descope's connection-status list
		// lets us avoid probing every app for user tokens; when it cannot answer,
		// fall back to per-app probes to preserve visibility.
		if (apps.length > 0 && descopeTenantId) {
			const supportsUserScope = (app: (typeof apps)[number]) => {
				// Detect real OAuth by config (appType is unreliable — see comment
				// in `listProviders`). Registry override always wins when known.
				const a = app as typeof app & {
					useDcr?: boolean;
				};
				const isOAuth = !!(
					app.authorizationUrl ||
					app.discoveryUrl ||
					app.tokenUrl ||
					app.clientId ||
					a.useDcr
				);
				const known = providerMap.get(app.id);
				return known ? known.supportedScopes.includes("user") : isOAuth;
			};
			const connectedUserAppIds = userId
				? await listUserConnectedAppIds(client, userId)
				: null;
			const checks = apps.flatMap((app, index) => [
				{
					index,
					appId: app.id,
					tokenScope: "tenant" as const,
					fetch: () =>
						fetchTenantConnectionToken(client, app.id, descopeTenantId),
				},
				...(userId &&
				supportsUserScope(app) &&
				(connectedUserAppIds === null || connectedUserAppIds.has(app.id))
					? [
							{
								index,
								appId: app.id,
								tokenScope: "user" as const,
								fetch: () => fetchConnectionToken(client, app.id, userId),
							},
						]
					: []),
			]);
			const checked = await runTokenChecks(
				checks,
				"[Connections] Failed to check connection",
			);
			const tenantResults: (ConnectionToken | null)[] = [];
			const userResults: (ConnectionToken | null)[] = [];
			checks.forEach((check, i) => {
				const result = checked[i];
				if (!result) return;
				(check.tokenScope === "tenant" ? tenantResults : userResults)[
					check.index
				] = result.token;
				if (result.failed)
					unchecked.push({
						appId: check.appId,
						providerName: apps[check.index]?.name ?? check.appId,
						tokenScope: check.tokenScope,
					});
			});
			const now = Math.floor(Date.now() / 1000);
			for (let i = 0; i < apps.length; i++) {
				const app = apps[i];
				if (!app) continue;
				const tenantToken = tenantResults[i];
				const userToken = userResults[i];
				if (tenantToken) {
					const expiresAt =
						typeof tenantToken.expiresAt === "number" &&
						tenantToken.expiresAt > 0
							? tenantToken.expiresAt
							: null;
					const isExpired = expiresAt != null && expiresAt < now;
					connections.push(
						mapConnectionRecord({
							appId: app.id,
							providerName: app.name,
							status: tenantToken.reconnectNeeded
								? "reconnect_needed"
								: isExpired
									? "expired"
									: "connected",
							connectedAt: null,
							tokenExpiresAt: expiresAt,
							scopes: Array.isArray(tenantToken.scopes)
								? tenantToken.scopes
								: [],
							tokenScope: "tenant",
						}),
					);
				}
				if (userToken) {
					const expiresAt =
						typeof userToken.expiresAt === "number" && userToken.expiresAt > 0
							? userToken.expiresAt
							: null;
					const isExpired = expiresAt != null && expiresAt < now;
					connections.push(
						mapConnectionRecord({
							appId: app.id,
							providerName: app.name,
							status: userToken.reconnectNeeded
								? "reconnect_needed"
								: isExpired
									? "expired"
									: "connected",
							connectedAt: null,
							tokenExpiresAt: expiresAt,
							scopes: Array.isArray(userToken.scopes) ? userToken.scopes : [],
							tokenScope: "user",
							connectedByUserId: userId,
							connectedByEmail: context.user?.email,
						}),
					);
				}
			}
		}
		return {
			data: connections,
			...(unchecked.length > 0 && { unchecked }),
		};
	});

/**
 * Initiate an OAuth connection flow. CIMD providers build their own
 * authorization URL; every other provider delegates to Descope Adaptive
 * Connect so provider-specific OAuth params are preserved.
 */
export const initiateConnection = authedOs.initiateConnection
	// Adaptive Connect always writes the authenticated human's own credential.
	// It never creates or changes a tenant secret, so requiring
	// `integrations:manage` here would incorrectly make personal OAuth an
	// organization-administration action.
	.use(AUTHZ.appsRead)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				scopes?: string | string[];
				redirectUri?: string;
				tokenScope?: "tenant" | "user";
			};
			context: BaseContext;
		}) => {
			const orgId = requireOrgId(context);
			const userId = requireUserId(context);
			// The post-consent landing must be a route that actually exists. Tedix OS
			// owns /oauth/callback. This default only covers callers that
			// pass no redirectUri — i.e. non-browser callers: the OS client always
			// sends an explicit redirectUri built from window.location.origin,
			// because the callback's completion postMessage is filtered strictly
			// same-origin, so a tenant-host initiator ({slug}.os.tedix.dev) must
			// land back on its own host, not on this launcher-host default.
			const osBase = context.env.OS_URL || "https://os.tedix.dev";
			const redirectUrl = input.redirectUri
				? assertConnectReturnUrl(context.env, input.redirectUri)
				: `${osBase}/oauth/callback`;
			const requestedScopes = await resolveConnectionConsentScopes({
				db: context.db,
				orgId,
				providerId: input.appId,
				requestedScopes: input.scopes,
			});
			const referencedProviders = await collectReferencedProviders(
				context.db,
				orgId,
			);
			if (!referencedProviders.ids.has(input.appId)) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Connection provider is not installed for this organization",
				);
			}
			const provider = await loadExistingStaticOAuthProvider({
				env: context.env,
				providerId: input.appId,
			});
			if (provider?.clientId === TEDIX_OUTBOUND_MCP_OAUTH_CLIENT_ID) {
				// A personal grant is the caller's own credential; only an
				// organization-wide grant is an administration action.
				const personal = input.tokenScope === "user";
				if (!personal && !userHoldsPermission(context, "integrations:manage")) {
					throw createError(
						ErrorCodes.FORBIDDEN,
						"CIMD consent creates an organization grant. Required: integrations:manage",
					);
				}
				const organization = await getOrganizationById(context.db, orgId);
				if (!organization?.descopeTenantId) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"Organization has no Descope tenant binding",
					);
				}
				if (!provider.authorizationUrl || !provider.tokenUrl) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"CIMD provider is missing authorization or token endpoint",
					);
				}
				const pinned = await getConnectionProviderById(context.db, input.appId);
				if (!pinned?.pinnedIssuer) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"CIMD provider has no validated issuer pin",
					);
				}
				const resource = getUrlParam(
					provider.authorizationUrlParams ?? [],
					"resource",
				);
				if (!resource) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"CIMD provider has no RFC 8707 resource binding",
					);
				}
				const verifier = generatePkceVerifier();
				const state = await sealOutboundMcpOAuthState(
					{
						appId: input.appId,
						organizationId: orgId,
						tenantId: organization.descopeTenantId,
						...(personal ? { userId } : {}),
						grantedBy: userId,
						expectedIssuer: pinned.pinnedIssuer,
						issSupported: pinned.authorizationResponseIssSupported === true,
						tokenUrl: provider.tokenUrl,
						resource,
						redirectUrl,
						codeVerifier: verifier,
						scopes: requestedScopes ?? [],
					},
					context.env.SECRETS_MASTER_KEY,
				);
				return {
					redirectUrl: await buildCimdAuthorizationUrl({
						authorizationUrl: provider.authorizationUrl,
						clientId: TEDIX_OUTBOUND_MCP_OAUTH_CLIENT_ID,
						redirectUri: TEDIX_OUTBOUND_MCP_OAUTH_REDIRECT_URI,
						state,
						codeVerifier: verifier,
						scopes: requestedScopes ?? [],
						additionalParams: provider.authorizationUrlParams,
					}),
					state,
				};
			}
			// Adaptive Connect calls Descope on the user's behalf and therefore needs
			// the original Descope session token. CIMD performs its own authorization
			// code + PKCE flow above, so requiring that raw token would break verified
			// user calls relayed through the MCP gateway, which intentionally forwards
			// identity and permissions rather than browser credentials.
			const userToken = resolveAdaptiveConnectUserToken(context.headers);
			if (!userToken) {
				throw createError(
					ErrorCodes.UNAUTHORIZED,
					"Initiating OAuth connections requires a Descope user session (Bearer JWT or DS cookie)",
				);
			}
			const state = crypto.randomUUID();
			// `getAdaptiveConnectUrl` throws a plain Error when Descope rejects the
			// connect call. Letting that escape produces an unshaped 500 that the
			// oRPC client cannot decode ("Malformed Orpc Error Response"), so the
			// operator sees no reason at all — only that Connect failed. Convert it
			// the way `requestAdaptiveConnect` already does, so the actual Descope
			// status and message reach the caller.
			let url: string;
			try {
				({ url } = await getAdaptiveConnectUrl(
					input.appId,
					redirectUrl,
					context.env,
					userToken,
					undefined,
					requestedScopes,
				));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				// Descope answers a rejected token with a generic
				// E061005 "Failed to find acceptable JWT token", which does not say
				// WHICH property it disliked. The forwarded credential passes this
				// API's own authentication, so the interesting question is how the
				// token Descope sees differs from one it would accept. Report the
				// deciding claims — never the token, and no user-identifying values.
				const claims = decodeTokenUnsafe(userToken);
				const tokenShape = claims
					? {
							iss: claims.iss || null,
							aud: Array.isArray(claims.aud)
								? claims.aud
								: claims.aud
									? [claims.aud]
									: [],
							expired: isTokenExpired(userToken),
							expiresInSeconds: claims.exp
								? claims.exp - Math.floor(Date.now() / 1000)
								: null,
						}
					: { undecodable: true };
				console.error("[Connections] Adaptive Connect failed", {
					appId: input.appId,
					scopeCount: requestedScopes?.length ?? 0,
					tokenShape,
					message,
				});
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					`Adaptive Connect failed for ${input.appId}: ${message} [token ${JSON.stringify(tokenShape)}]`,
				);
			}
			console.log(`[Connections] Initiated connection: appId=${input.appId}`);
			return {
				redirectUrl: url,
				state,
			};
		},
	);
