import { ORPCError } from "@orpc/server";
import { EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { demoSendingBlock } from "@tedix/api-contract/utils/demo-sending-gate";
import { validateToken } from "@tedix/auth/jwt";
import { extractTediRuntimeApiScopes } from "@tedix/auth/tedi-identity";
import { extractTediJwtClaims, getTenantId } from "@tedix/auth/types";
import { withIdentityRoutingSnapshot } from "@tedix/db/identity-routing-cache";
import {
	D1ReadTimeoutError,
	isTransientD1ReadError,
} from "@tedix/db/utils/d1-retry";
import {
	extractBearerToken,
	isServiceBinding,
} from "@tedix/worker-kit/request-auth";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { bindBrowserAgentSeat } from "./browser-agent-seat";
import {
	isForwardedMcpUserCall,
	resolveServiceBindingOrganizationId,
} from "./forwarded-mcp-user";
import {
	bindApprovedToolUser,
	bindExchangedToken,
	bindForwardedMcpUser,
	bindWorkloadExchange,
	hasVerifiedForwardedMcpUser,
	readActingUserHeader,
	readServiceBindingAgentIdentity,
} from "./forwarded-service-binding";
import {
	base,
	createError,
	ErrorCodes,
	isAuthInfrastructureError,
} from "./orpc";
import {
	authenticateApiKey,
	authenticateM2MJwt,
	authenticateTediJwt,
	authenticateUserJwt,
	resolveOrganizationForIdentityToken,
} from "./orpc-authentication";

/**
 * Service binding authentication (Worker-to-Worker only).
 *
 * Used for internal endpoints that should NOT be publicly accessible:
 * - syncFromDescope (MCP service calls via binding)
 * - analytics tracking (MCP internal calls via binding)
 *
 * No token fallback — service binding is the only accepted path.
 * Callers must use wrangler service bindings (API_SERVICE) to reach these endpoints.
 */
export const withServiceAuth = base.middleware(async ({ context, next }) => {
	if (isServiceBinding(context.headers)) {
		context.authType = "service-binding";
		return next({ context });
	}

	// No token fallback — service binding is the only accepted path
	throw createError(
		ErrorCodes.UNAUTHORIZED,
		"Service binding required. Direct HTTP with service tokens is no longer supported. Ensure API_SERVICE binding is configured in wrangler.jsonc.",
	);
});

/**
 * Tedi authentication middleware (V2).
 *
 * Validates Descope JWT from tedi containers and extracts identity:
 * - tediId: from top-level JWT claim
 * - descopeUserId: from JWT template ({{user.userId}})
 * - entityType: "tedi"
 *
 * Also accepts service binding passthrough from apps/tedi Worker.
 *
 * Used by: mcpCredentials.resolve, connections (tedi endpoints)
 */
export const withTediAuth = base.middleware(async ({ context, next }) => {
	// Service Binding detection
	if (isServiceBinding(context.headers)) {
		context.authType = "service-binding";
		if (!context.organizationId) {
			context.organizationId =
				await resolveServiceBindingOrganizationId(context);
		}
		return next({ context });
	}

	const authHeader =
		context.headers.get("Authorization") ??
		context.headers.get("authorization");
	if (!authHeader?.startsWith("Bearer ")) {
		throw createError(ErrorCodes.UNAUTHORIZED, "Missing Authorization header");
	}

	const token = authHeader.slice("Bearer ".length);
	if (!token.startsWith("eyJ")) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Invalid token format — expected JWT",
		);
	}

	try {
		const payload = await validateToken(token, {
			projectId: context.env.DESCOPE_PROJECT_ID,
			baseUrl: context.env.DESCOPE_BASE_URL,
			allowTediJwt: true,
			auditClaims: {
				surface: "api:rpc.tedi-auth",
				expected: [context.env.DESCOPE_PROJECT_ID],
			},
		});

		const { claims: tediClaims, error: tediClaimError } =
			extractTediJwtClaims(payload);
		if (!tediClaims) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				tediClaimError ?? "Not a tedi JWT — missing first-class tedi claims",
			);
		}

		context.authType = "tedi";
		context.tediId = tediClaims.tediId;
		context.descopeUserId = tediClaims.descopeUserId;
		context.tediScopes = extractTediRuntimeApiScopes(payload);

		const tenantId = getTenantId(payload);
		if (tenantId && !context.organizationId) {
			try {
				const org = await resolveOrganizationForIdentityToken(
					context,
					payload,
					tenantId,
				);
				if (org) {
					context.organizationId = org.id;
				}
			} catch (error) {
				console.warn(
					"[Auth] Tedi JWT middleware: failed to resolve org from tenant claim",
					{ exception: safeExceptionTopology(error) },
				);
			}
		}

		// Cross-tedi guard
		const tediIdHeader =
			context.headers.get("X-Tedix-Tedi-Id") ??
			context.headers.get("x-tedix-tedi-id");
		if (tediIdHeader && tediIdHeader !== tediClaims.tediId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"X-Tedix-Tedi-Id header does not match JWT tediId claim",
			);
		}

		return next({ context });
	} catch (error) {
		if (error instanceof ORPCError) throw error;
		const message =
			error instanceof Error ? error.message : "Token validation failed";
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			`Tedi JWT validation failed: ${message}`,
		);
	}
});

/**
 * Authentication middleware with dedupe pattern
 *
 * This middleware implements the oRPC dedupe pattern:
 * - If auth context is already populated (user, serviceAccount, or apiKey), skip validation
 * - If not authenticated, try all auth strategies in order
 * - On success, populates context fields; on failure, throws UNAUTHORIZED
 *
 * Supports 3 authentication strategies (tried in order):
 * 1. User JWT (Tedix OS and other human-facing surfaces)
 * 2. M2M JWT (service accounts via client_credentials)
 * 3. API Key (testing, automation)
 *
 * Note: scope enforcement is applied per-procedure via createScopeMiddleware().
 *
 * Usage in routers:
 * ```typescript
 * import { withAuth } from "../orpc-forwarded-identity";
 * const os = implement(contract).$context<BaseContext>();
 * export const router = os.router({
 *   myProcedure: os.myProcedure
 *     .use(withAuth)
 *     .handler(async ({ context }) => { ... })
 * });
 * ```
 *
 * Both handlers authenticate here and only here: `/rpc/*` and `/v1/*` each build
 * a bare context via `createContext()` and run this middleware in the chain.
 * There is no Hono-level pre-authentication step for the REST surface — an
 * earlier `authenticateRequest()` helper described that design but was never
 * wired up, so it has been deleted. Nested in-process calls reuse the verified
 * forwarded identity within the same request, but still run their own guards.
 */
export const withAuth = base.middleware(async (options, input) => {
	const { context } = options;
	// `bun run-local --demo` serves sample data: sending and scheduling stay off.
	if (
		(context.env as CloudflareEnv & { TEDIX_DEMO_SENDING_OFF?: string })
			.TEDIX_DEMO_SENDING_OFF === "true"
	) {
		const block = demoSendingBlock(options.path.join("/"), input);
		if (block) throw createError(ErrorCodes.FORBIDDEN, block.message);
	}
	const next: typeof options.next = async (...args) => {
		if (context.apiKey?.purpose === "external_agent_bootstrap")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Bootstrap credentials are no longer accepted",
			);
		if (!context.env.AGENT_REVIEW_PROJECT_ID) return options.next(...args);
		const { guardAgentReviewAccess } =
			await import("../services/agent-review-access");
		return guardAgentReviewAccess(
			context,
			input,
			async () => options.next(...args),
			options.path,
		);
	};
	// Console credentials never inherit service-binding or general tedi authority.
	const consoleToken = extractBearerToken(context.headers.get("Authorization"));
	if (consoleToken?.startsWith("tcs_")) {
		if (options.path.join(".") !== "tediConsole.read")
			throw createError(ErrorCodes.FORBIDDEN, "Console sessions are read-only");
		const { authenticateTediConsoleSession } =
			await import("./tedi-console-auth");
		await authenticateTediConsoleSession(context, consoleToken);
		return next({ context });
	}

	// Service binding detection: trusted Worker-to-Worker transport. When the
	// MCP edge forwards a human caller token, authenticate and authorize as that
	// user instead of treating the transport as the principal.
	if (isServiceBinding(context.headers)) {
		const callerType = context.headers.get("X-Tedix-Caller-Type");
		if (callerType === EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER) {
			bindWorkloadExchange(context);
			return next({ context });
		}
		if (isForwardedMcpUserCall(context.headers)) {
			// The forwarded token is trusted as already verified, so it is honoured
			// only from the gateway's own entrypoint. Any other Worker on the
			// internal binding sending these headers could otherwise act as any
			// user by forwarding a token it made up.
			if (context.serviceBindingPrincipal !== "mcp-edge") {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"A forwarded user identity is accepted only from the MCP gateway",
				);
			}
			if (!hasVerifiedForwardedMcpUser(context)) {
				await bindForwardedMcpUser(context);
			}
			return next({ context });
		}

		context.authType = "service-binding";
		if (!context.organizationId) {
			context.organizationId =
				await resolveServiceBindingOrganizationId(context);
		}
		readActingUserHeader(context);
		const approvedToolUser = context.headers.get("X-Tedix-Approved-Tool-User");
		if (approvedToolUser) await bindApprovedToolUser(context, approvedToolUser);
		readServiceBindingAgentIdentity(context);
		// Token exchange pilot: a forwarded exchanged token must verify for this
		// exact procedure and then narrows the call to its scopes. With the
		// pilot off the header is ignored and nothing changes.
		const exchangedToken = context.headers.get("X-Tedix-Exchanged-Token");
		// A nested in-process call reuses the context; its token is already
		// consumed and keeps narrowing the inner call.
		if (
			exchangedToken &&
			!context.exchangedToken &&
			(context.env as CloudflareEnv & { TOKEN_EXCHANGE_PILOT?: string })
				.TOKEN_EXCHANGE_PILOT === "on"
		) {
			await bindExchangedToken(context, exchangedToken, options.path);
		}
		return next({ context });
	}

	// DEDUPE PATTERN: Skip authentication if already done
	// This allows auth to run either at Hono level (REST) or in middleware (RPC)
	const alreadyAuthenticated =
		context.user !== undefined ||
		context.serviceAccount !== undefined ||
		context.apiKey !== undefined;

	if (!alreadyAuthenticated) {
		// Strategy 1: Try User JWT authentication
		try {
			await withIdentityRoutingSnapshot(context.db, () =>
				authenticateUserJwt(context),
			);
		} catch (userJwtError) {
			if (isAuthInfrastructureError(userJwtError)) throw userJwtError;
			if (
				userJwtError instanceof ORPCError &&
				userJwtError.code === ErrorCodes.FORBIDDEN
			) {
				throw userJwtError;
			}
			// Strategy 2: Try M2M JWT authentication
			try {
				await authenticateM2MJwt(context);
			} catch (m2mJwtError) {
				// Strategy 3: Try Tedi V2 JWT authentication
				try {
					await authenticateTediJwt(context);
				} catch (tediJwtError) {
					// Strategy 4: Try API Key authentication
					try {
						await withIdentityRoutingSnapshot(context.db, () =>
							authenticateApiKey(context),
						);
					} catch (apiKeyError) {
						// A key was presented but its lookup did not finish. Answering
						// 401 would tell the host its working key is invalid.
						if (
							apiKeyError instanceof D1ReadTimeoutError ||
							isTransientD1ReadError(apiKeyError)
						) {
							if (
								options.path.join(".") ===
								"tedis.getEmbeddedProviderAvailability"
							) {
								console.warn(
									"[Auth] Embedded provider availability could not verify the API key",
									{
										event: "tedix.embedded_provider_availability.unavailable",
										exception: safeExceptionTopology(apiKeyError),
									},
								);
								// No provider data is disclosed when identity cannot be
								// verified; the host gets a typed, fail-closed answer.
								return {
									output: { enabled: false, unavailable: true },
									context,
								};
							}
							throw createError(
								ErrorCodes.SERVICE_UNAVAILABLE,
								"Database temporarily unavailable; retry shortly",
							);
						}
						// All strategies failed
						const details = {
							userJwt:
								userJwtError instanceof Error
									? userJwtError.message
									: "Invalid user JWT",
							m2mJwt:
								m2mJwtError instanceof Error
									? m2mJwtError.message
									: "Invalid M2M JWT",
							tediJwt:
								tediJwtError instanceof Error
									? tediJwtError.message
									: "Invalid tedi JWT",
							apiKey:
								apiKeyError instanceof Error
									? apiKeyError.message
									: "Invalid API key",
						};
						console.warn(
							"[Auth] All auth strategies failed:",
							JSON.stringify(details),
						);
						throw createError(
							ErrorCodes.UNAUTHORIZED,
							"Authentication failed: No valid credentials provided",
							details,
						);
					}
				}
			}
		}
	}

	// Note: scope enforcement is handled via createScopeMiddleware(requiredScope)
	// on a per-procedure basis (see comment below).

	if (!alreadyAuthenticated) await bindBrowserAgentSeat(context);
	return next({ context });
});
