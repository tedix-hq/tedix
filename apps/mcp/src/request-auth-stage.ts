import { gatewayReadBinding } from "./lib/gateway-read-cache";
import { readExternalAgentSessionAuth } from "./external-agent-session-cache";
import { poppyAccessError, poppyAccessToken } from "./personal-agent-session";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { extractTediJwtClaims } from "@tedix/auth/types";
import {
	applyInboundTrustHeaderHygiene,
	isServiceBinding,
} from "@tedix/worker-kit/request-auth";
import {
	resolveAihM2mClientScopeContext,
	resolveAihM2mTediOrganizationId,
	resolveExternalAgentSessionAuth,
} from "./aih-m2m-scope-context";
import {
	isTrustedBrowserBridge,
	rejectExpiredJwt,
	validateAuth,
} from "./auth-helpers";
import {
	humanMcpGrantFailureResponse,
	resolveHumanMcpSelection,
	type MultiOrgMcpSelection,
} from "./human-mcp-grant";
import {
	decideM2mAudiencePolicy,
	recordM2mTokenAudience,
	resolveMcpExpectedAudience,
} from "./m2m-token-audience";
import { extractAppFromHostname } from "./hostname";
import {
	reassertTrustedWorkflowTediTaskId,
	WORKFLOW_TEDI_TASK_ID_HEADER,
} from "./mcp/workflow-tedi-task-id";
import {
	resolveTediProfileAuth,
	tediProfileFailureResponse,
	type TediProfileAuth,
} from "./tedi-profile-auth";
import {
	externalAgentValidationFailureResponse,
	recordExternalAgentValidation,
} from "./external-agent-validation";
import {
	recordMcpAccessDenial,
	type McpAccessDenialReason,
} from "./mcp/security-decision";
import { isReadOnlyToolCall } from "./read-only-tool-call";
import type { ResolvedApp } from "./resolution";
import {
	peekResolvedAppForAttribution,
	resolveAppFromHostname,
} from "./resolution";
import type { HostnameInfo } from "./hostname";
import {
	PRE_TOOL_LIVE_GRANT_DEADLINE_MS,
	type requestPhaseTimings,
} from "./mcp/phase-timings";
import { withStepBudget } from "./lib/step-budget";
import { createMcpLogger } from "./log";

const log = createMcpLogger("mcp.auth");

/**
 * Longest one external-agent session check may hold a call. Past it the call
 * is refused as unavailable, with the caller told to retry; the check reads
 * the API, which has answered in over 20 s while its database was saturated.
 */
const EXTERNAL_AGENT_SESSION_BUDGET_MS = 3_000;
/** Time left for the grant refusal to reach the caller before the pre-tool deadline refuses the call. */
const PRE_TOOL_REFUSAL_RESERVE_MS = 250;

export interface RequestAuthState {
	request: Request;
	hostnameInfo: HostnameInfo;
	earlyResolvedApp: ResolvedApp | null;
	oauthJwtPayload: Record<string, unknown> | undefined;
	multiOrgSelection: MultiOrgMcpSelection | null;
	isMcpPath: boolean;
	mcpEndpoint: boolean;
	poppyInterface: boolean;
	hasPoppyAccessToken: boolean;
	hasAnyAuth: boolean | string | null;
	logAuthAccessTiming: () => void;
}

/** Strip external trust markers before dispatch while preserving service-binding identity. */
export function stripUntrustedRequestHeaders(request: Request): Request {
	if (!isServiceBinding(request.headers)) {
		const hygienic = new Headers(request.headers);
		const before = [...hygienic.keys()].length;
		applyInboundTrustHeaderHygiene(hygienic, false);
		if ([...hygienic.keys()].length !== before) {
			request = new Request(request, {
				headers: hygienic,
				signal: request.signal,
			});
		}
	}
	return request;
}

export async function authenticateRequest(
	request: Request,
	url: URL,
	hostname: string,
	env: CloudflareEnv,
	ctx: ExecutionContext,
	phaseTimings: ReturnType<typeof requestPhaseTimings>,
	authPhaseStartedAt: number,
	includeTenantPolicyPresence = false,
): Promise<RequestAuthState | Response> {
	// Step 2: Validate OAuth/auth for MCP routes
	const hasAuthHeader = request.headers.get("Authorization");
	const hasApiKeyHeader =
		request.headers.get("X-API-Key") || request.headers.get("x-api-key");
	const hasServiceBinding = isServiceBinding(request.headers);
	const isMcpPath = url.pathname === "/mcp" || url.pathname.startsWith("/mcp/");
	const mcpEndpoint = url.pathname === "/mcp" || url.pathname === "/mcp/";
	const poppyInterface =
		/^\/mcp\/poppy\/(tasks|feedback|conversations(?:\/.*)?)$/.test(
			url.pathname,
		);
	const hasPoppyAccessToken =
		isMcpPath && poppyAccessToken(request.headers) !== undefined;
	if (
		hasPoppyAccessToken &&
		(hasApiKeyHeader || hasServiceBinding || !(poppyInterface || mcpEndpoint))
	)
		return poppyAccessError("invalid_token");
	const hasAnyAuth =
		!hasPoppyAccessToken &&
		(hasAuthHeader || hasApiKeyHeader || hasServiceBinding);
	// Skill-run provenance the skill-runtime bridge asserts. Captured before the
	// strip below and re-set only for validated service-binding callers, so an
	// external caller cannot spoof it — memory_learn trusts x-tedix-skill-run-id
	// as a fact-source URI (`skill://runs/<id>`).
	let inboundSkillRunId: string | null = null;
	let inboundSkillId: string | null = null;
	let inboundWorkflowStepId: string | null = null;
	let inboundWorkflowStepName: string | null = null;
	let inboundWorkflowStepCount: string | null = null;
	let inboundWorkflowStepAttempt: string | null = null;
	let inboundWorkflowExecutionEpoch: string | null = null;
	let inboundWorkflowCallId: string | null = null;
	let inboundWorkflowIdempotencyKey: string | null = null;
	let inboundWorkflowTediTaskId: string | null = null;

	if (isMcpPath) {
		// Security: Unconditionally strip all inbound trust-asserting x-tedix-*
		// headers from every incoming MCP request — authenticated or not. This
		// prevents external callers from spoofing identity / skill-run provenance
		// on public (unauthenticated) apps. They are only re-set below after
		// successful validation: x-tedix-auth-* from the verified principal, and
		// x-tedix-skill-run-id / -skill-id only for trusted service-binding callers.
		inboundSkillRunId = request.headers.get("x-tedix-skill-run-id");
		inboundSkillId = request.headers.get("x-tedix-skill-id");
		inboundWorkflowStepId = request.headers.get("x-tedix-workflow-step-id");
		inboundWorkflowStepName = request.headers.get("x-tedix-workflow-step-name");
		inboundWorkflowStepCount = request.headers.get(
			"x-tedix-workflow-step-count",
		);
		inboundWorkflowStepAttempt = request.headers.get(
			"x-tedix-workflow-step-attempt",
		);
		inboundWorkflowExecutionEpoch = request.headers.get(
			"x-tedix-workflow-execution-epoch",
		);
		inboundWorkflowCallId = request.headers.get("x-tedix-workflow-call-id");
		inboundWorkflowTediTaskId = request.headers.get(
			WORKFLOW_TEDI_TASK_ID_HEADER,
		);
		inboundWorkflowIdempotencyKey =
			request.headers.get("idempotency-key") ??
			request.headers.get("x-idempotency-key");
		const incomingTrustHeaders = [...request.headers.keys()].filter(
			(k) =>
				k.startsWith("x-tedix-auth-") ||
				k === "x-tedix-skill-run-id" ||
				k === "x-tedix-skill-id" ||
				k.startsWith("x-tedix-workflow-"),
		);
		if (incomingTrustHeaders.length > 0) {
			const stripped = new Headers(request.headers);
			for (const h of incomingTrustHeaders) stripped.delete(h);
			request = new Request(request, {
				headers: stripped,
				signal: request.signal,
			});
		}
	}

	// Extract app information from hostname (needed for early app resolution below)
	const hostnameInfo = extractAppFromHostname(hostname, env);
	if (
		hasPoppyAccessToken &&
		hostnameInfo.type !== "subdomain" &&
		hostnameInfo.type !== "custom"
	)
		return poppyAccessError("invalid_token");

	// An expired token needs no app or tool catalog to refuse. Record the
	// denial only for an app this isolate already holds; resolving it here
	// would cost an apps/api lookup for every stale client retry.
	if (isMcpPath && hasAnyAuth) {
		const expired = rejectExpiredJwt(request, env, hostname);
		if (expired) {
			const knownApp = peekResolvedAppForAttribution(hostnameInfo);
			if (knownApp)
				await recordMcpAccessDenial({
					request,
					resolvedApp: knownApp,
					env,
					ctx,
					reason: "authentication_failed",
					httpStatus: expired.status,
				});
			return expired;
		}
	}

	// Resolve app early (Worker-level cache hit ~0ms) so proxy targets can
	// validate against the exact resource audience recorded on their app row.
	let earlyResolvedApp: ResolvedApp | null = null;
	let earlyAuthMode: string | undefined;
	let oauthJwtPayload: Record<string, unknown> | undefined;
	let multiOrgSelection: MultiOrgMcpSelection | null = null;
	const recordAuthRefusal = (
		reason: McpAccessDenialReason,
		response: Response,
	): Response => {
		if (earlyResolvedApp)
			ctx.waitUntil(
				recordMcpAccessDenial({
					request,
					resolvedApp: earlyResolvedApp,
					env,
					ctx,
					reason,
					httpStatus: response.status,
				}),
			);
		return response;
	};
	// Content-free auth stage timing, logged once for a human principal:
	// fixed stage names and durations only.
	const authStages: Record<string, number> = {};
	let authLast = Date.now();
	const authStarted = authLast;
	const markAuth = (stage: string) => {
		const now = Date.now();
		authStages[`${stage}_ms`] = now - authLast;
		authLast = now;
		phaseTimings.mark(`auth_${stage}`);
	};
	if (
		isMcpPath &&
		hasAnyAuth &&
		(hostnameInfo.type === "subdomain" || hostnameInfo.type === "custom")
	) {
		phaseTimings.mark("auth_resolve_start");
		try {
			earlyResolvedApp = await phaseTimings.measure("catalogResolution", () =>
				resolveAppFromHostname(hostnameInfo, env, ctx),
			);
			markAuth("resolve");
			earlyAuthMode = earlyResolvedApp?.metadata?.mcpConfig?.authMode as
				| string
				| undefined;
		} catch {
			// Non-fatal — full resolution below will surface the error
		}
	}

	if (isMcpPath && hasAnyAuth) {
		const trustedBrowserBridge = isTrustedBrowserBridge(request.headers);
		if (!hasAuthHeader && hasApiKeyHeader) {
			const apiKey = hasApiKeyHeader;
			const headers = new Headers(request.headers);
			headers.set("Authorization", `Bearer ${apiKey}`);
			headers.delete("X-API-Key");
			request = new Request(request.url, {
				method: request.method,
				headers,
				body: request.body,
				signal: request.signal,
				// @ts-expect-error — duplex needed for streaming body in Workers
				duplex: "half",
			});
		}

		// The credential transport header cannot exempt a human OAuth grant
		// from its exact resource audience or live consent checks.
		const expectedAudience = trustedBrowserBridge
			? undefined
			: resolveMcpExpectedAudience({
					hostname,
					authMode: earlyAuthMode,
					configuredAudience:
						earlyResolvedApp?.metadata?.mcpConfig?.expectedAudience,
				});
		if (!trustedBrowserBridge && !expectedAudience) {
			if (earlyResolvedApp) {
				await recordMcpAccessDenial({
					request,
					resolvedApp: earlyResolvedApp,
					env,
					ctx,
					reason: "oauth_audience_not_configured",
					httpStatus: 503,
				});
			}
			return new Response(
				JSON.stringify({
					error: "oauth_audience_not_configured",
					message:
						"This proxy-target MCP server has no configured OAuth audience.",
				}),
				{ status: 503, headers: { "Content-Type": "application/json" } },
			);
		}
		const authResult = await validateAuth(request, env, {
			hostname,
			expectedAudience: expectedAudience ?? undefined,
			mcpServerId:
				typeof earlyResolvedApp?.metadata?.mcpConfig?.descopeResourceId ===
				"string"
					? earlyResolvedApp.metadata.mcpConfig.descopeResourceId
					: undefined,
		});
		markAuth("token");

		if (authResult instanceof Response) {
			if (earlyResolvedApp) {
				await recordMcpAccessDenial({
					request,
					resolvedApp: earlyResolvedApp,
					env,
					ctx,
					reason: "authentication_failed",
					httpStatus: authResult.status,
				});
			}
			return authResult;
		}

		if (authResult) {
			const headers = new Headers(request.headers);
			headers.set("x-tedix-auth-type", authResult.type);
			if (authResult.type === "delegated-mcp") {
				// The signed Home dispatch ceiling is the only scope source on this
				// request. Do not enter the AIH branch that rehydrates the full tedi
				// profile from D1, or accept inbound identity headers.
				const liveTedi = await resolveTediProfileAuth(
					env,
					authResult.claims.tediId,
				);
				if (liveTedi.status !== "active") {
					return recordAuthRefusal(
						"tedi_profile_validation_failed",
						tediProfileFailureResponse(liveTedi, "delegated-mcp"),
					);
				}
				if (liveTedi.orgId !== authResult.claims.organizationId) {
					return recordAuthRefusal(
						"delegated_tenant_mismatch",
						Response.json(
							{ error: "delegated_tenant_mismatch" },
							{ status: 403 },
						),
					);
				}
				headers.set("x-tedix-auth-type", "tedi");
				headers.set("x-tedix-auth-credential-mode", "delegated-mcp");
				headers.set("x-tedix-auth-request-run-id", authResult.claims.runId);
				headers.set(
					"x-tedix-auth-request-root-run-id",
					authResult.claims.homeRunId,
				);
				headers.set(
					"x-tedix-auth-request-work-item-id",
					authResult.claims.workItemId,
				);
				if (liveTedi.mcpEndpoints !== undefined)
					headers.set(
						"x-tedix-auth-mcp-endpoints",
						JSON.stringify(liveTedi.mcpEndpoints),
					);
				headers.set("x-tedix-auth-tedi-id", authResult.claims.tediId);
				headers.set("x-tedix-auth-user-id", authResult.claims.tediId);
				headers.set("x-tedix-auth-org-id", authResult.claims.organizationId);
				headers.set("x-tedix-auth-scopes", authResult.claims.scopes.join(" "));
			} else if (authResult.type === "service-binding") {
				// Internal service-binding caller (skill-runtime, internal Workers).
				// Propagate identity from the X-Tedix-* headers the caller set,
				// and signal "service" auth-type to the McpServer factory so
				// callers like skill-runtime bypass Code Mode and get individual
				// tools instead of the collapsed `code` tool.
				headers.set("x-tedix-auth-type", "service");
				if (authResult.userId) {
					headers.set("x-tedix-auth-user-id", authResult.userId);
				}
				// Only an explicit X-Tedix-Tedi-Id makes the caller a tedi.
				// authResult.userId may instead be X-Tedix-Acting-User (Home
				// kernel direct reads); conflating it into tediId forced every
				// kernel call down the tedi credential path, where
				// fetchTediToken 400s on a non-tedi id and the user-credential
				// leg always failed. For tedi callers userId === X-Tedix-Tedi-Id
				// so this is behavior-identical for them.
				{
					const callerTediId = request.headers.get("X-Tedix-Tedi-Id");
					if (callerTediId) {
						headers.set("x-tedix-auth-tedi-id", callerTediId);
					}
				}
				// Kernel marker → kernel audit actor. Propagated the
				// same way as acting-user/tedi-id: the incoming x-tedix-auth-*
				// namespace is unconditionally stripped above, so this header can
				// only originate from validateAuth's authenticated service-binding
				// result (apps/api kernel sent X-Tedix-Kernel), never
				// from an external caller.
				if (authResult.kernel) {
					headers.set("x-tedix-auth-kernel", "true");
					if (authResult.approvedFactoryRequestId)
						headers.set(
							"x-tedix-auth-approved-factory-request",
							authResult.approvedFactoryRequestId,
						);
					if (authResult.approvedWorkResponderUserId)
						headers.set(
							"x-tedix-auth-approved-work-responder",
							authResult.approvedWorkResponderUserId,
						);
					if (authResult.approvedHomeUserId)
						headers.set(
							"x-tedix-auth-approved-home-user",
							authResult.approvedHomeUserId,
						);
				}
				if (authResult.organizationId)
					headers.set("x-tedix-auth-org-id", authResult.organizationId);
				if (authResult.scopes && authResult.scopes.length > 0)
					headers.set("x-tedix-auth-scopes", authResult.scopes.join(" "));
				// Skill-run provenance: re-assert only for trusted service-binding
				// callers (the skill-runtime bridge). Stripped from the inbound
				// request above, so an external caller cannot spoof a victim's
				// skill-run-id (which memory_learn trusts as a fact-source URI).
				if (inboundSkillRunId) {
					headers.set("x-tedix-skill-run-id", inboundSkillRunId);
				}
				if (inboundSkillId) {
					headers.set("x-tedix-skill-id", inboundSkillId);
				}
				if (inboundWorkflowStepId) {
					headers.set("x-tedix-workflow-step-id", inboundWorkflowStepId);
				}
				if (inboundWorkflowStepName) {
					headers.set("x-tedix-workflow-step-name", inboundWorkflowStepName);
				}
				if (inboundWorkflowStepCount) {
					headers.set("x-tedix-workflow-step-count", inboundWorkflowStepCount);
				}
				if (inboundWorkflowStepAttempt) {
					headers.set(
						"x-tedix-workflow-step-attempt",
						inboundWorkflowStepAttempt,
					);
				}
				if (inboundWorkflowExecutionEpoch) {
					headers.set(
						"x-tedix-workflow-execution-epoch",
						inboundWorkflowExecutionEpoch,
					);
				}
				if (inboundWorkflowCallId) {
					headers.set("x-tedix-workflow-call-id", inboundWorkflowCallId);
				}
				if (inboundWorkflowIdempotencyKey) {
					headers.set(
						"x-tedix-workflow-idempotency-key",
						inboundWorkflowIdempotencyKey,
					);
				}
			} else if (authResult.type === "oauth") {
				if (authResult.userId)
					headers.set("x-tedix-auth-user-id", authResult.userId);
				if (authResult.organizationId)
					headers.set("x-tedix-auth-org-id", authResult.organizationId);
				if (authResult.email)
					headers.set("x-tedix-auth-email", authResult.email);
				if (authResult.clientId)
					headers.set("x-tedix-auth-client-id", authResult.clientId);
				// Hoist JWT payload so tenant-match enforcement (below, outside this
				// block's scope) can access it without a ReferenceError.
				oauthJwtPayload = authResult.payload as Record<string, unknown>;
				const jwtPayload = authResult.payload as Record<string, unknown>;
				const mcpServerId = earlyResolvedApp?.metadata?.mcpConfig
					?.descopeResourceId as string | undefined;
				let aihM2mTediProfileAuth: TediProfileAuth | null = null;
				let aihM2mClient: Awaited<
					ReturnType<typeof resolveAihM2mClientScopeContext>
				>;
				try {
					aihM2mClient = mcpServerId
						? await resolveAihM2mClientScopeContext(
								env,
								jwtPayload,
								mcpServerId,
								{
									bearerToken:
										request.headers
											.get("Authorization")
											?.match(/^Bearer\s+(.+)$/i)?.[1] ??
										request.headers.get("X-API-Key") ??
										undefined,
									// Defense in depth (audit CC-2): bound a tedi client's
									// baked registration scopes to its current live D1
									// capability profile at request time, so a stale-broad
									// Descope client credential — e.g. a capability downgrade
									// that has not yet propagated to the client registration —
									// can never exceed the tedi's live profile. Resolved fresh
									// (uncached) and reused below for the scope header.
									resolveTediProfileScopes: async (tediId) => {
										aihM2mTediProfileAuth = await resolveTediProfileAuth(
											env,
											tediId,
										);
										// A tedi without live authority gets no scopes; the
										// request is answered with its failure response below.
										return aihM2mTediProfileAuth.status === "active"
											? aihM2mTediProfileAuth.scopes
											: [];
									},
								},
							)
						: null;
				} catch (error) {
					return externalAgentValidationFailureResponse(error);
				}
				const { claims: tediClaims, error: tediClaimError } =
					extractTediJwtClaims(authResult.payload);
				if (authResult.m2mAudience) {
					const policy = decideM2mAudiencePolicy({
						policy: earlyResolvedApp?.metadata?.mcpConfig?.m2mAudiencePolicy,
						outcome: authResult.m2mAudience.outcome,
						resolvedClientId: aihM2mClient?.clientId,
						now: new Date(),
					});
					recordM2mTokenAudience(env, {
						audit: authResult.m2mAudience,
						payload: jwtPayload,
						clientResolved: aihM2mClient !== null,
						mcpServerId,
						appId: earlyResolvedApp?.app.id,
						appSlug: earlyResolvedApp?.app.slug,
						policy,
					});
					// Signature validation deferred the audience check for this
					// machine token. Require resource binding before accepting its
					// direct tedi claims, even when the audience policy is audit-only.
					const unboundDirectTedi =
						tediClaims !== null &&
						aihM2mClient === null &&
						authResult.m2mAudience.outcome !== "match";
					if (policy.reject || unboundDirectTedi) {
						if (earlyResolvedApp)
							await recordMcpAccessDenial({
								request,
								resolvedApp: earlyResolvedApp,
								env,
								ctx,
								reason: "authentication_failed",
								httpStatus: 401,
							});
						return new Response(
							JSON.stringify({
								error: "invalid_token",
								message: "Token audience does not name this MCP server.",
							}),
							{
								status: 401,
								headers: {
									"Content-Type": "application/json",
									"WWW-Authenticate": buildWwwAuthenticate(
										hostname,
										"invalid_token",
										"audience",
									),
								},
							},
						);
					}
				}
				markAuth("client");

				if (tediClaimError) {
					log.warn("Invalid tedi JWT claims", {
						event: "auth.tedi_claims_invalid",
						reason: tediClaimError,
					});
				}

				if (
					!tediClaims &&
					!aihM2mClient &&
					!trustedBrowserBridge &&
					authResult.localDemo !== true
				) {
					const config = earlyResolvedApp?.metadata?.mcpConfig;
					if (!mcpServerId || !expectedAudience)
						return recordAuthRefusal(
							"human_mcp_resource_not_configured",
							Response.json(
								{ error: "human_mcp_resource_not_configured" },
								{ status: 503 },
							),
						);
					const resolved = await resolveHumanMcpSelection(
						authResult.payload,
						env,
						{
							audience: expectedAudience,
							mcpServerId,
							multiOrganization: config?.multiOrgConsent === true,
							targetOrganization:
								request.headers.get("X-Tedix-Organization") ?? undefined,
							isReadOnlyCall: () =>
								isReadOnlyToolCall(request, earlyResolvedApp),
							waitUntil: (promise) => ctx.waitUntil(promise),
							maxBudgetMs: phaseTimings.preToolBudgetMs(
								PRE_TOOL_REFUSAL_RESERVE_MS,
							),
							liveCheckBudgetMs: () => {
								if (phaseTimings.preToolBudgetMs() === undefined) return;
								phaseTimings.extendDeadline(PRE_TOOL_LIVE_GRANT_DEADLINE_MS);
								return phaseTimings.preToolBudgetMs(
									PRE_TOOL_REFUSAL_RESERVE_MS,
								);
							},
						},
					);
					markAuth("grant");
					if (!resolved.ok)
						return humanMcpGrantFailureResponse(resolved, hostname);
					const selection = resolved.selection;
					if (selection.consentRevision) {
						headers.set(
							"x-tedix-auth-consent-revision",
							selection.consentRevision,
						);
						headers.set("x-tedix-auth-consent-resource-id", mcpServerId);
					}
					// A refreshed provider token cannot exceed this installation's consent.
					if (selection.effectiveScopes !== undefined)
						authResult.scopes = selection.effectiveScopes;
					if (Array.isArray(selection.allowedTools)) {
						headers.set(
							"x-tedix-auth-allowed-tools",
							JSON.stringify(selection.allowedTools),
						);
					}
					if (config?.multiOrgConsent === true) multiOrgSelection = selection;
					else if (
						selection.organizations.length !== 1 ||
						selection.organizations[0]?.organizationId !==
							earlyResolvedApp?.app.organizationId
					)
						return recordAuthRefusal(
							"human_mcp_tenant_mismatch",
							Response.json(
								{ error: "human_mcp_tenant_mismatch" },
								{ status: 403 },
							),
						);
				}
				if (tediClaims) {
					// First-class tedi identity: access key → JWT exchange.
					// Requires explicit top-level claims: tediId, entityType, descopeUserId.
					// Resolve capability profile + real org ID from D1 via API service binding.
					headers.set("x-tedix-auth-tedi-id", tediClaims.tediId);
					headers.set("x-tedix-auth-user-id", tediClaims.descopeUserId);
					headers.set("x-tedix-auth-type", "tedi");
					headers.set("x-tedix-auth-credential-mode", "direct-tedi-jwt");
					const directTediAuth = await resolveTediProfileAuth(
						env,
						tediClaims.tediId,
					);
					if (directTediAuth.status !== "active") {
						return recordAuthRefusal(
							"tedi_profile_validation_failed",
							tediProfileFailureResponse(directTediAuth, "direct-tedi-jwt"),
						);
					}
					// Override Descope tenant ID (e.g. "org_tedix") with real D1 org
					// UUID. Without this, tedi-originated calls query the wrong org.
					if (directTediAuth.orgId) {
						headers.set("x-tedix-auth-org-id", directTediAuth.orgId);
					}
					headers.set("x-tedix-auth-scopes", directTediAuth.scopes.join(" "));
					if (directTediAuth.mcpEndpoints !== undefined)
						headers.set(
							"x-tedix-auth-mcp-endpoints",
							JSON.stringify(directTediAuth.mcpEndpoints),
						);
				} else if (aihM2mClient) {
					// Descope AIH client-credentials tokens identify the registered
					// MCP client but do not currently include its scopes as JWT
					// claims. The registered client remains the authority for tedi
					// M2M callers, so hydrate scopes from the verified AIH client.
					headers.set("x-tedix-auth-credential-mode", "aih-m2m");
					if (aihM2mClient.clientId) {
						headers.set("x-tedix-auth-client-id", aihM2mClient.clientId);
					}
					if (aihM2mClient.externalAgent) {
						const validationStartedAt = performance.now();
						const externalAgentIdentity = aihM2mClient.externalAgent;
						const connectGateway =
							earlyResolvedApp?.metadata?.mcpConfig?.multiOrgConsent === true;
						let externalAgent: Awaited<
							ReturnType<typeof resolveExternalAgentSessionAuth>
						>;
						try {
							externalAgent = await phaseTimings.step(
								"external_agent_session",
								() =>
									withStepBudget(
										"external_agent_session_auth",
										EXTERNAL_AGENT_SESSION_BUDGET_MS,
										readExternalAgentSessionAuth(
											JSON.stringify([
												externalAgentIdentity.organizationId,
												externalAgentIdentity.principalId,
												externalAgentIdentity.sessionId,
												aihM2mClient.clientRecordId,
												[...aihM2mClient.scopes].sort(),
												connectGateway,
												includeTenantPolicyPresence,
											]),
											() =>
												resolveExternalAgentSessionAuth(
													{
														...env,
														API_SERVICE: aihM2mClient.clientRecordId.startsWith(
															"session:",
														)
															? env.API_SERVICE
															: (gatewayReadBinding(
																	env.API_SERVICE,
																) as Fetcher),
													},
													externalAgentIdentity,
													aihM2mClient.clientRecordId,
													aihM2mClient.scopes,
													false,
													connectGateway,
													includeTenantPolicyPresence,
												),
											(promise) => ctx.waitUntil(promise),
										),
										undefined,
										"warn",
									),
							);
						} catch (error) {
							recordExternalAgentValidation({
								env,
								appId: earlyResolvedApp?.app.id,
								appSlug: earlyResolvedApp?.app.slug,
								organizationId: aihM2mClient.externalAgent.organizationId,
								durationMs: performance.now() - validationStartedAt,
								error,
							});
							return externalAgentValidationFailureResponse(error);
						}
						recordExternalAgentValidation({
							env,
							appId: earlyResolvedApp?.app.id,
							appSlug: earlyResolvedApp?.app.slug,
							organizationId: externalAgent.principal.organizationId,
							durationMs: performance.now() - validationStartedAt,
						});
						markAuth("session");
						headers.delete("x-tedix-auth-user-id");
						headers.delete("x-tedix-auth-tedi-id");
						headers.set("x-tedix-auth-type", "external_agent");
						headers.set(
							"x-tedix-auth-org-id",
							externalAgent.principal.organizationId,
						);
						headers.set(
							"x-tedix-auth-external-principal-id",
							externalAgent.principal.id,
						);
						headers.set(
							"x-tedix-auth-external-session-id",
							externalAgent.session.id,
						);
						headers.set(
							"x-tedix-auth-external-client-record-id",
							aihM2mClient.clientRecordId,
						);
						if (jwtPayload.tedixWorkloadFederation !== true && mcpServerId) {
							headers.set("x-tedix-auth-external-mcp-server-id", mcpServerId);
						}
						headers.set(
							"x-tedix-auth-external-harness",
							externalAgent.session.harness,
						);
						headers.set(
							"x-tedix-auth-external-model",
							`${externalAgent.session.modelProvider}:${externalAgent.session.modelId}:${externalAgent.session.modelVersion}`,
						);
						headers.set("x-tedix-auth-scopes", externalAgent.scopes.join(" "));
						if (externalAgent.tenantPolicyFenced !== undefined) {
							headers.set(
								"x-tedix-auth-tenant-policy-fenced",
								String(externalAgent.tenantPolicyFenced),
							);
						}
						// Connect serves an external agent only in its own organization:
						// the session is the authority, so the selection is that one
						// organization's gateway, never a human consent selection.
						if (
							earlyResolvedApp?.metadata?.mcpConfig?.multiOrgConsent === true
						) {
							const gateway = externalAgent.connectGateway;
							if (!gateway)
								return new Response(
									JSON.stringify({ error: "organization_gateway_unavailable" }),
									{
										status: 503,
										headers: { "Content-Type": "application/json" },
									},
								);
							multiOrgSelection = {
								effectiveScopes: externalAgent.scopes,
								organizations: [
									{
										organizationId: externalAgent.principal.organizationId,
										descopeTenantId: gateway.descopeTenantId,
										gatewaySlug: gateway.slug,
									},
								],
							};
						}
					} else {
						headers.set("x-tedix-auth-type", "tedi");
						headers.set("x-tedix-auth-user-id", aihM2mClient.clientRecordId);
					}
					const tediTag = aihM2mClient.tags.find((tag) =>
						tag.startsWith("tedi:"),
					);
					const m2mTediId = tediTag ? tediTag.slice(5) : null;
					if (!aihM2mClient.externalAgent && m2mTediId) {
						const liveM2mTediAuth =
							aihM2mTediProfileAuth ??
							(await resolveTediProfileAuth(env, m2mTediId));
						if (liveM2mTediAuth.status !== "active") {
							return recordAuthRefusal(
								"tedi_profile_validation_failed",
								tediProfileFailureResponse(liveM2mTediAuth, "aih-m2m"),
							);
						}
						const organizationId = resolveAihM2mTediOrganizationId({
							liveOrganizationId: liveM2mTediAuth.orgId,
							servedAppOrganizationId: earlyResolvedApp?.app.organizationId,
						});
						if (organizationId) {
							headers.set("x-tedix-auth-org-id", organizationId);
						} else {
							// Never retain the platform Descope tenant from the M2M JWT as
							// customer data authority when neither trusted source resolved.
							headers.delete("x-tedix-auth-org-id");
						}
						headers.set("x-tedix-auth-tedi-id", m2mTediId);
						if (liveM2mTediAuth.mcpEndpoints !== undefined)
							headers.set(
								"x-tedix-auth-mcp-endpoints",
								JSON.stringify(liveM2mTediAuth.mcpEndpoints),
							);
					}
					// A tedi M2M grant is bound to this exact AIH server. Its effective
					// scopes are the intersection of the registered client's scopes
					// and the current D1 capability profile, resolved during hydration.
					// External agents already carry their live principal ceiling above.
					if (!aihM2mClient.externalAgent)
						headers.set("x-tedix-auth-scopes", aihM2mClient.scopes.join(" "));
				} else if (authResult.scopes) {
					// Human OAuth token — scopes come from AIH policy
					headers.set("x-tedix-auth-scopes", authResult.scopes.join(" "));
					const tediId =
						typeof jwtPayload?.tediId === "string"
							? jwtPayload.tediId
							: undefined;
					if (tediId) {
						headers.set("x-tedix-auth-tedi-id", tediId);
					}
				}
				// Note: human callers (no tediId in token) get resolved later
				// after app resolution provides the organizationId
			}
			reassertTrustedWorkflowTediTaskId(
				headers,
				inboundWorkflowTediTaskId,
				authResult.type,
			);
			request = new Request(request, { headers, signal: request.signal });
		}
	}

	phaseTimings.add("auth", authPhaseStartedAt);
	phaseTimings.phases.auth = Math.max(
		0,
		(phaseTimings.phases.auth ?? 0) -
			(phaseTimings.phases.catalogResolution ?? 0),
	);

	return {
		request,
		hostnameInfo,
		earlyResolvedApp,
		oauthJwtPayload,
		multiOrgSelection,
		isMcpPath,
		mcpEndpoint,
		poppyInterface,
		hasPoppyAccessToken,
		hasAnyAuth,
		logAuthAccessTiming() {
			markAuth("access");
			console.log(
				JSON.stringify({
					_tr: "mcp_auth_timing",
					total_ms: Date.now() - authStarted,
					...authStages,
				}),
			);
		},
	};
}
