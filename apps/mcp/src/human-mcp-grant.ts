import { hasResourceAudience } from "@tedix/auth/resource-audience";
import { extractJwtScopes, type JWTPayload } from "@tedix/auth/types";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { type ApiClient, getApiClient } from "./lib/api-client";
import { StepBudgetExceededError, withStepBudget } from "./lib/step-budget";
import { trackMcpEvent } from "./mcp/utils/analytics";

export interface MultiOrgMcpSelection {
	/** The consent revision this request was judged against. */
	consentRevision?: string;
	effectiveScopes?: string[];
	/** Grant-selected tool profile; null or absent means unrestricted. */
	allowedTools?: string[] | null;
	organizations: Array<{
		organizationId: string;
		descopeTenantId: string;
		gatewaySlug: string;
	}>;
}

/**
 * The OAuth challenge is reserved for a confirmed unusable credential.
 */
export type HumanMcpSelectionResult =
	| { ok: true; selection: MultiOrgMcpSelection }
	| { ok: false; unavailable: boolean; invalidToken?: true; reason: string };

type HumanMcpSelectionConfig = {
	audience: string;
	mcpServerId: string;
	tenantId?: string;
	multiOrganization?: boolean;
	/** Explicit organization routing target; loads that membership only. */
	targetOrganization?: string;
	/**
	 * Resolves true only for a call to a tool known to be read-only. It lets a
	 * check that gets no decision in time (provider timeout, slow or failed API
	 * call) fall back to a recent allow for the same grant; a write keeps
	 * failing closed.
	 */
	isReadOnlyCall?: () => Promise<boolean>;
	/**
	 * Longest the whole check may take. A call that must reach its tool by a
	 * deadline gets its answer, a retryable `grant_check_timeout`, before it.
	 */
	maxBudgetMs?: number;
};

/** How long an earlier allow may stand in for an unanswered check of a read. */
const GRANT_FALLBACK_MAX_AGE_MS = 5 * 60_000;
/**
 * A read with a recent allow waits this long for the API, not the whole budget.
 * A warm API answers in well under a second (p99 1 s); a cold API isolate needs
 * two to three seconds to load, which left the read no time for the rest of
 * its pre-tool stages.
 */
const GRANT_READ_FALLBACK_AFTER_MS = 1_500;
const GRANT_FALLBACK_MAX_ENTRIES = 200;
const lastAllowedSelections = new Map<
	string,
	{ at: number; selection: MultiOrgMcpSelection }
>();

function rememberAllowedSelection(
	key: string,
	selection: MultiOrgMcpSelection,
): void {
	lastAllowedSelections.delete(key);
	lastAllowedSelections.set(key, { at: Date.now(), selection });
	while (lastAllowedSelections.size > GRANT_FALLBACK_MAX_ENTRIES)
		lastAllowedSelections.delete(lastAllowedSelections.keys().next().value!);
}

/**
 * Accept only a human token for this one resource, then resolve its signed
 * selected tenant IDs through the API's live consent and membership check.
 * The gateway discards the decision as soon as the check succeeds.
 */
export async function validateHumanMcpSelection(
	payload: JWTPayload,
	env: CloudflareEnv,
	config: HumanMcpSelectionConfig,
): Promise<MultiOrgMcpSelection | null> {
	const result = await resolveHumanMcpSelection(payload, env, config);
	return result.ok ? result.selection : null;
}

/**
 * Temporary grant failures ask the caller to retry without signing in again.
 * Policy denials do not start OAuth.
 *
 * A timeout is a 503 like any other unavailable check, never a 504: the API
 * gives provider reads two seconds because a stalled read did not recover in
 * ten either, and clients resend a 503 `human_mcp_grant_unavailable` on their
 * own. The reason tells the cases apart.
 */
export function humanMcpGrantFailureResponse(
	result: Extract<HumanMcpSelectionResult, { ok: false }>,
	hostname: string,
): Response {
	if (result.invalidToken) {
		return Response.json(
			{ error: "invalid_token", reason: result.reason },
			{
				status: 401,
				headers: {
					"WWW-Authenticate": buildWwwAuthenticate(hostname, "invalid_token"),
					"X-Tedix-Grant-Reason": result.reason,
				},
			},
		);
	}
	// A busy grant store is not a rate limit: agents back off a long time on 429.
	const retryAfter = result.reason === "grant_store_busy" ? "2" : "5";
	return Response.json(
		result.unavailable
			? {
					error: "human_mcp_grant_unavailable",
					reason: result.reason,
					message:
						result.reason === "provider_unavailable"
							? "The access check could not verify your consent or organization membership. Retry in 5 seconds. You can stay signed in."
							: `The Tedix access check did not return a decision. Retry in ${retryAfter} seconds. You can stay signed in.`,
				}
			: {
					error: "human_mcp_grant_invalid",
					reason: result.reason,
					message:
						result.reason === "grant_missing"
							? "Access denied (grant_missing): this sign-in skipped choosing organizations, and you have no active earlier sign-in of this agent to reuse."
							: `Access denied (${result.reason}).`,
				},
		{
			status: result.unavailable ? 503 : 403,
			headers: {
				// Read by the edge's `tedix.mcp.error` log event.
				"X-Tedix-Grant-Reason": result.reason,
				...(result.unavailable ? { "Retry-After": retryAfter } : {}),
			},
		},
	);
}

type HumanMcpGrantDecision = Awaited<
	ReturnType<ApiClient["organizations"]["verifyMultiOrgMcpGrant"]>
>;

/** Whole grant check, including ledger reads and binding retries. */
const HUMAN_MCP_GRANT_BUDGET_MS = 15_000;
const HUMAN_MCP_GRANT_ATTEMPTS = 2;
/** A retry needs room for the API's D1 reads to answer, not just start. */
const GRANT_RETRY_MIN_REMAINING_MS = 2_000;

/** Content-free class of a failed grant-check call: never a message or body. */
function grantFailureKind(error: unknown): string {
	if (error instanceof StepBudgetExceededError) return "timeout";
	// ORPCError carries `status`; a non-oRPC body (MalformedResponseError)
	// carries the HTTP status on `response`.
	const shaped = error as {
		status?: unknown;
		response?: { status?: unknown };
	} | null;
	const status = shaped?.status ?? shaped?.response?.status;
	return typeof status === "number" ? `http_${status}` : "fetch_error";
}

/**
 * One metric per human grant check: outcome, attempts and latency. Query
 * `toolName = "human_mcp_grant"` to watch `grant_check_failed` and how often a
 * retry recovered (`attempts = 2`, `grantOutcome = allowed`).
 */
function recordHumanMcpGrantCheck(
	env: CloudflareEnv,
	input: {
		clientId: string;
		durationMs: number;
		attempts: number;
		outcome: string;
		failureKind?: string;
	},
): void {
	trackMcpEvent(env, {
		timestamp: new Date().toISOString(),
		eventType: "auth_validation",
		authType: "oauth",
		clientId: input.clientId,
		toolName: "human_mcp_grant",
		durationMs: input.durationMs,
		success: input.outcome === "allowed",
		errorCode: input.outcome === "allowed" ? undefined : input.outcome,
		metadata: {
			grantOutcome: input.outcome,
			attempts: input.attempts,
			...(input.failureKind ? { failureKind: input.failureKind } : {}),
		},
	});
}

/** {@link validateHumanMcpSelection} with the denial reason kept. */
export async function resolveHumanMcpSelection(
	payload: JWTPayload,
	env: CloudflareEnv,
	config: HumanMcpSelectionConfig,
): Promise<HumanMcpSelectionResult> {
	const invalid = (reason: string): HumanMcpSelectionResult => ({
		ok: false,
		unavailable: false,
		reason,
	});
	const exactAudience = hasResourceAudience(payload, config.audience);
	const selected = payload.tedixSelectedOrganizations;
	const revision = payload.tedixConsentRevision;
	// A re-sign-in whose scopes the existing provider consent already covers
	// skips the consent screen, so the token carries neither Tedix claim. The
	// API then judges it against the person's newest live grant for this client.
	const inherit = selected === undefined && revision === undefined;
	if (
		!exactAudience ||
		payload.token_type !== "access_token" ||
		typeof payload.sub !== "string" ||
		!payload.sub ||
		typeof payload.dci !== "string" ||
		!payload.dci ||
		typeof payload.azp !== "string" ||
		!payload.azp ||
		(!inherit &&
			(typeof revision !== "string" ||
				!revision ||
				!Array.isArray(selected) ||
				selected.length < 1 ||
				selected.length > 10 ||
				selected.some(
					(id) => typeof id !== "string" || !id || id.length > 256,
				) ||
				new Set(selected).size !== selected.length))
	) {
		return invalid("token_claims_invalid");
	}
	const scopes = extractJwtScopes(payload).filter(
		(scope) => !["openid", "offline_access"].includes(scope),
	);
	if (scopes.length === 0) return invalid("scope_missing");
	const singleOrganizationMismatch = (tenantIds: readonly unknown[]) =>
		!config.multiOrganization &&
		(tenantIds.length !== 1 ||
			payload.dct !== tenantIds[0] ||
			(config.tenantId && tenantIds[0] !== config.tenantId));
	if (!inherit && singleOrganizationMismatch(selected as unknown[]))
		return invalid("token_claims_invalid");
	const input = {
		descopeUserId: payload.sub,
		...(inherit
			? { inheritExistingGrant: true as const }
			: {
					selectedTenantIds: selected as string[],
					consentRevision: revision as string,
				}),
		mcpServerId: config.mcpServerId,
		clientId: payload.azp,
		consentId: payload.dci,
		tokenScopes: scopes,
		supportsConsentScopeCeiling: true as const,
		...(config.multiOrganization &&
		config.targetOrganization &&
		config.targetOrganization !== "auto" &&
		config.targetOrganization.length <= 256
			? { targetOrganization: config.targetOrganization }
			: {}),
	};
	const grantKey = JSON.stringify([config.audience, input]);
	const started = Date.now();
	const deadline =
		started +
		Math.min(HUMAN_MCP_GRANT_BUDGET_MS, config.maxBudgetMs ?? Infinity);
	const recent = lastAllowedSelections.get(grantKey);
	const standIn =
		recent &&
		Date.now() - recent.at <= GRANT_FALLBACK_MAX_AGE_MS &&
		config.isReadOnlyCall &&
		(await config.isReadOnlyCall().catch(() => false))
			? recent.selection
			: undefined;
	const standInResult = (
		attempts: number,
		failureKind: string,
	): HumanMcpSelectionResult | undefined => {
		// A concurrent check may have invalidated this cached allow.
		if (!standIn || lastAllowedSelections.get(grantKey) !== recent)
			return undefined;
		recordHumanMcpGrantCheck(env, {
			clientId: input.clientId,
			durationMs: Date.now() - started,
			attempts,
			outcome: "allowed",
			failureKind,
		});
		return { ok: true, selection: standIn };
	};
	let attempts = 0;
	let failureKind: string | undefined;
	let decision: HumanMcpGrantDecision | null = null;
	// Only a dropped binding fetch is retried, once, inside the same budget.
	// A 5xx or an unavailable decision means D1 or the provider is busy:
	// retrying adds load, and the gateway read cache holds that answer for
	// five seconds anyway. Timeouts and 4xx answers are not retried either.
	while (true) {
		attempts += 1;
		({ decision, failureKind } = await withStepBudget(
			"human_mcp_grant",
			Math.max(
				1,
				Math.min(
					deadline - Date.now(),
					standIn ? GRANT_READ_FALLBACK_AFTER_MS : Infinity,
				),
			),
			Promise.resolve().then(() =>
				getApiClient({
					serviceFetch: env.API_SERVICE,
				}).organizations.verifyMultiOrgMcpGrant(input),
			),
		).then(
			(answer) => ({ decision: answer, failureKind: undefined }),
			(error: unknown) => ({
				decision: null,
				failureKind: grantFailureKind(error),
			}),
		));
		const transient = !decision && failureKind === "fetch_error";
		if (
			!transient ||
			standIn ||
			attempts >= HUMAN_MCP_GRANT_ATTEMPTS ||
			deadline - Date.now() < GRANT_RETRY_MIN_REMAINING_MS
		)
			break;
		await new Promise((resolve) =>
			setTimeout(resolve, 200 + Math.floor(Math.random() * 300)),
		);
	}
	recordHumanMcpGrantCheck(env, {
		clientId: input.clientId,
		durationMs: Date.now() - started,
		attempts,
		outcome: decision
			? decision.allowed
				? "allowed"
				: decision.reason
			: "grant_check_failed",
		failureKind,
	});
	// The API was unreachable, failed or outlived this request's budget: the
	// grant was not judged.
	if (!decision) {
		// A 4xx answer means the call itself was refused, not that the API was
		// slow or down.
		const apiUnanswered =
			failureKind === "timeout" ||
			failureKind === "fetch_error" ||
			failureKind?.startsWith("http_5");
		const stoodIn = apiUnanswered
			? standInResult(attempts, `${failureKind}_cached_allow`)
			: undefined;
		if (stoodIn) return stoodIn;
		return {
			ok: false,
			unavailable: true,
			reason:
				failureKind === "timeout"
					? "grant_check_timeout"
					: "grant_check_failed",
		};
	}
	if (!decision.allowed) {
		const { reason } = decision;
		if (reason === "provider_timeout") {
			const stoodIn = standInResult(attempts, "provider_timeout_cached_allow");
			if (stoodIn) return stoodIn;
		}
		if (
			reason === "provider_unavailable" ||
			reason === "provider_timeout" ||
			reason === "grant_store_busy"
		)
			return { ok: false, unavailable: true, reason };
		lastAllowedSelections.delete(grantKey);
		if (reason === "consent_obsolete" || reason === "provider_consent_missing")
			return { ok: false, unavailable: false, invalidToken: true, reason };
		return invalid(reason);
	}
	const consentRevision = inherit ? decision.consentRevision : revision;
	const organizationTenants = decision.organizations.map(
		(org) => org.descopeTenantId,
	);
	if (
		typeof consentRevision !== "string" ||
		organizationTenants.length === 0 ||
		new Set(organizationTenants).size !== organizationTenants.length ||
		(inherit
			? singleOrganizationMismatch(organizationTenants)
			: organizationTenants.some(
					(tenantId) => !(selected as unknown[]).includes(tenantId),
				))
	) {
		lastAllowedSelections.delete(grantKey);
		return invalid("selection_mismatch");
	}
	const effectiveScopes = decision.effectiveScopes;
	if (effectiveScopes === undefined)
		return { ok: false, unavailable: true, reason: "grant_check_failed" };
	if (
		effectiveScopes.length === 0 ||
		effectiveScopes.some((scope) => !scopes.includes(scope))
	) {
		lastAllowedSelections.delete(grantKey);
		return invalid("scope_missing");
	}
	const selection: MultiOrgMcpSelection = {
		consentRevision,
		organizations: decision.organizations,
		effectiveScopes,
		allowedTools: decision.allowedTools ?? null,
	};
	rememberAllowedSelection(grantKey, selection);
	return { ok: true, selection };
}
