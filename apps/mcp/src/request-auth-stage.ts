import {
	applyInboundTrustHeaderHygiene,
	isServiceBinding,
} from "@tedix/worker-kit/request-auth";
import { rejectExpiredJwt } from "./auth-descope";
import { extractAppFromHostname, type HostnameInfo } from "./hostname";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import type { requestPhaseTimings } from "./mcp/phase-timings";
import {
	recordMcpAccessDenial,
	type McpAccessDenialReason,
} from "./mcp/security-decision";
import {
	reassertTrustedWorkflowTediTaskId,
	WORKFLOW_TEDI_TASK_ID_HEADER,
} from "./mcp/workflow-tedi-task-id";
import { poppyAccessError, poppyAccessToken } from "./personal-agent-session";
import { authenticateRequestOAuth } from "./request-auth-oauth";
import { verifyRequestToken } from "./request-auth-token";
import type { ResolvedApp } from "./resolution-types";
import {
	peekResolvedAppForAttribution,
	resolveAppFromHostname,
} from "./resolution";
import {
	resolveTediProfileAuth,
	tediProfileFailureResponse,
} from "./tedi-profile-auth";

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
		return poppyAccessError(
			"invalid_token",
			undefined,
			mcpEndpoint ? hostname : undefined,
		);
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
	let inboundReasonTurn = false;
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
		inboundReasonTurn =
			request.headers.get("x-tedix-workflow-reason-turn") === "1";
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
		return poppyAccessError(
			"invalid_token",
			undefined,
			mcpEndpoint ? hostname : undefined,
		);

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
		} catch {
			// Non-fatal — full resolution below will surface the error
		}
	}

	if (isMcpPath && hasAnyAuth) {
		const verification = await verifyRequestToken({
			request,
			hostname,
			env,
			ctx,
			earlyResolvedApp,
			hasAuthHeader,
			hasApiKeyHeader,
			markAuth,
		});
		if (verification instanceof Response) return verification;
		request = verification.request;
		const { authResult, trustedBrowserBridge, expectedAudience } = verification;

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
				if (liveTedi.selfSkillTediSlug)
					headers.set(
						"x-tedix-auth-self-skill-tedi-slug",
						encodeURIComponent(liveTedi.selfSkillTediSlug),
					);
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
				if (inboundReasonTurn) headers.set("x-tedix-workflow-reason-turn", "1");
				if (inboundWorkflowIdempotencyKey) {
					headers.set(
						"x-tedix-workflow-idempotency-key",
						inboundWorkflowIdempotencyKey,
					);
				}
			} else if (authResult.type === "oauth") {
				const selection = await authenticateRequestOAuth({
					request,
					headers,
					hostname,
					env,
					ctx,
					earlyResolvedApp,
					authResult,
					trustedBrowserBridge,
					expectedAudience,
					includeTenantPolicyPresence,
					phaseTimings,
					markAuth,
					recordAuthRefusal,
				});
				if (selection instanceof Response) return selection;
				oauthJwtPayload = authResult.payload as Record<string, unknown>;
				multiOrgSelection = selection;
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
