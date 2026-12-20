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
	| {
			ok: false;
			unavailable: boolean;
			invalidToken?: true;
			reason: string;
			grantPath?: LiveGrantPath;
	  };

type LiveGrantPath =
	| "no_background_context"
	| "platform_admin"
	| "cache_cold"
	| "cache_expired"
	| "live_required";

type HumanMcpSelectionConfig = {
	audience: string;
	mcpServerId: string;
	tenantId?: string;
	multiOrganization?: boolean;
	/** Explicit organization routing target; loads that membership only. */
	targetOrganization?: string;
	/** Only a call to a tool known to be read-only may use a cached grant. */
	isReadOnlyCall?: () => Promise<boolean>;
	waitUntil?: (promise: Promise<unknown>) => void;
	/**
	 * Longest the whole check may take. A call that must reach its tool by a
	 * deadline gets its answer, a retryable `grant_check_timeout`, before it.
	 */
	maxBudgetMs?: number;
	/**
	 * Called once when no cached selection can answer, before the check waits
	 * for the API. Its result replaces `maxBudgetMs`, so the caller can give a
	 * live check on a cold API isolate more time than a cached answer needs.
	 */
	liveCheckBudgetMs?: () => number | undefined;
};

const GRANT_REVALIDATE_MS = 5_000;
const GRANT_MAX_AGE_MS = 5 * 60_000;
const GRANT_MAX_ENTRIES = 200;

type GrantCacheEntry = {
	selection?: MultiOrgMcpSelection;
	verifiedAt: number;
	refreshAfter: number;
	refreshing?: true;
	lastDecision: number;
};
const grantCache = new WeakMap<Fetcher, Map<string, GrantCacheEntry>>();
let checkSequence = 0;

/** Validate a human token's signed selection against the grant ledger. */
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
				...(result.grantPath ? { "X-Tedix-Grant-Path": result.grantPath } : {}),
				...(result.unavailable ? { "Retry-After": retryAfter } : {}),
			},
		},
	);
}

type HumanMcpGrantDecision = Awaited<
	ReturnType<ApiClient["organizations"]["verifyMultiOrgMcpGrant"]>
>;

/**
 * Whole grant check, including ledger reads and binding retries. A check on
 * a new API isolate needed up to 13.6 s (19 Dec) and about 18 s minutes after
 * a deploy (20 Dec), so the pre-tool deadline, not this cap, bounds a live check.
 */
const HUMAN_MCP_GRANT_BUDGET_MS = 30_000;
const HUMAN_MCP_GRANT_ATTEMPTS = 2;
/** A retry needs room for the API's D1 reads to answer, not just start. */
const GRANT_RETRY_MIN_REMAINING_MS = 2_000;
/** A warm API answers a grant check in well under a second. */
const GRANT_HEDGE_AFTER_MS = 3_000;

/**
 * Ask once more on a new API request when the first is still unanswered,
 * and use whichever answers first. On 20 Dec 2026 one check landed on a new
 * API isolate that started it 18 s late and answered after the 26 s budget,
 * while the same API answered other grant checks in 150 ms. A failure waits
 * for the other request; only when both fail does the check fail.
 */
function hedgeSlowCheck<T>(
	first: Promise<T>,
	deadline: number,
	startSecond: () => Promise<T>,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let outstanding = 1;
		const fail = (error: unknown) => {
			if (--outstanding > 0) return;
			clearTimeout(timer);
			reject(error);
		};
		const timer = setTimeout(() => {
			if (deadline - Date.now() < GRANT_RETRY_MIN_REMAINING_MS) return;
			outstanding += 1;
			startSecond().then(resolve, fail);
		}, GRANT_HEDGE_AFTER_MS);
		first.then((result) => {
			clearTimeout(timer);
			resolve(result);
		}, fail);
	});
}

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
			(config.tenantId !== undefined &&
				config.tenantId !== "" &&
				tenantIds[0] !== config.tenantId));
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
	const started = Date.now();
	const waitUntil = config.waitUntil;
	const grantKey = JSON.stringify([
		config.audience,
		config.multiOrganization === true,
		config.tenantId,
		payload.iss,
		payload.dct,
		input,
	]);
	let cache = grantCache.get(env.API_SERVICE);
	if (waitUntil && !cache) {
		cache = new Map();
		grantCache.set(env.API_SERVICE, cache);
	}
	const platformAdmin = scopes.includes("platform:admin");
	const cacheable = waitUntil && !platformAdmin ? cache : undefined;
	let entry = cacheable?.get(grantKey);
	if (cacheable && !entry) {
		entry = { verifiedAt: 0, refreshAfter: 0, lastDecision: 0 };
		cacheable.set(grantKey, entry);
		if (cacheable.size > GRANT_MAX_ENTRIES)
			cacheable.delete(cacheable.keys().next().value!);
	}

	const verify = async (fresh = false): Promise<HumanMcpSelectionResult> => {
		const checkedAt = Date.now();
		const check = ++checkSequence;
		const isCurrent = () =>
			entry && cacheable?.get(grantKey) === entry && check > entry.lastDecision;
		let decision: HumanMcpGrantDecision;
		try {
			decision = await getApiClient({
				serviceFetch: env.API_SERVICE,
				bypassReadCache: fresh,
			}).organizations.verifyMultiOrgMcpGrant(input);
		} catch (error) {
			if (grantFailureKind(error).startsWith("http_4") && isCurrent())
				cacheable?.delete(grantKey);
			throw error;
		}
		const result = validateGrantDecision(decision, {
			inherit,
			revision,
			selected,
			scopes,
			singleOrganizationMismatch,
		});
		if (entry && isCurrent()) {
			if (result.ok) {
				entry.selection = result.selection;
				entry.verifiedAt = checkedAt;
				entry.refreshAfter = Date.now() + GRANT_REVALIDATE_MS;
				entry.lastDecision = check;
			} else if (!result.unavailable) {
				cacheable?.delete(grantKey);
			}
		}
		return result;
	};

	if (
		waitUntil &&
		entry?.selection &&
		Date.now() - entry.verifiedAt < GRANT_MAX_AGE_MS &&
		config.isReadOnlyCall &&
		(await config.isReadOnlyCall().catch(() => false)) &&
		cacheable?.get(grantKey) === entry &&
		Date.now() - entry.verifiedAt < GRANT_MAX_AGE_MS
	) {
		const selection = entry.selection;
		if (!entry.refreshing && Date.now() >= entry.refreshAfter) {
			const refreshing = entry;
			refreshing.refreshing = true;
			const refreshStarted = Date.now();
			waitUntil(
				withStepBudget(
					"human_mcp_grant_refresh",
					HUMAN_MCP_GRANT_BUDGET_MS,
					verify(),
				)
					.then(
						(result) => report(result, 1, refreshStarted, "background_refresh"),
						(error: unknown) =>
							report(null, 1, refreshStarted, grantFailureKind(error)),
					)
					.finally(() => {
						delete refreshing.refreshing;
						refreshing.refreshAfter = Date.now() + GRANT_REVALIDATE_MS;
					}),
			);
		}
		report({ ok: true, selection }, 0, started, "cached_allow");
		return { ok: true, selection };
	}

	let grantPath: LiveGrantPath;
	if (!waitUntil) grantPath = "no_background_context";
	else if (platformAdmin) grantPath = "platform_admin";
	else if (!entry?.selection || cacheable?.get(grantKey) !== entry)
		grantPath = "cache_cold";
	else if (Date.now() - entry.verifiedAt >= GRANT_MAX_AGE_MS)
		grantPath = "cache_expired";
	else grantPath = "live_required";
	const liveBudgetMs = config.liveCheckBudgetMs?.();
	const deadline = Math.min(
		started + HUMAN_MCP_GRANT_BUDGET_MS,
		liveBudgetMs !== undefined
			? Date.now() + liveBudgetMs
			: started + (config.maxBudgetMs ?? Infinity),
	);

	function report(
		result: HumanMcpSelectionResult | null,
		attempts: number,
		from: number,
		failureKind?: string,
	): void {
		recordHumanMcpGrantCheck(env, {
			clientId: input.clientId,
			durationMs: Date.now() - from,
			attempts,
			outcome: result
				? result.ok
					? "allowed"
					: result.reason
				: "grant_check_failed",
			failureKind,
		});
	}

	let attempts = 0;
	let failureKind: string;
	// Retry a dropped binding fetch once, within the original request budget.
	while (true) {
		attempts += 1;
		const first = verify();
		// A cold check can finish after the gateway answers. Keep its I/O in
		// the originating request so the retry can use the verified result.
		waitUntil?.(first.catch(() => {}));
		const pending = hedgeSlowCheck(first, deadline, () => {
			attempts += 1;
			const second = verify(true);
			waitUntil?.(second.catch(() => {}));
			return second;
		});
		try {
			const result = await withStepBudget(
				"human_mcp_grant",
				Math.max(1, deadline - Date.now()),
				pending,
			);
			report(result, attempts, started);
			return result;
		} catch (error) {
			failureKind = grantFailureKind(error);
		}
		if (
			failureKind !== "fetch_error" ||
			attempts >= HUMAN_MCP_GRANT_ATTEMPTS ||
			deadline - Date.now() < GRANT_RETRY_MIN_REMAINING_MS
		)
			break;
		await new Promise((resolve) =>
			setTimeout(resolve, 200 + Math.floor(Math.random() * 300)),
		);
	}
	report(null, attempts, started, failureKind);
	return {
		ok: false,
		unavailable: true,
		reason:
			failureKind === "timeout" ? "grant_check_timeout" : "grant_check_failed",
		...(failureKind === "timeout" ? { grantPath } : {}),
	};
}

function validateGrantDecision(
	decision: HumanMcpGrantDecision,
	{
		inherit,
		revision,
		selected,
		scopes,
		singleOrganizationMismatch,
	}: {
		inherit: boolean;
		revision: unknown;
		selected: unknown;
		scopes: readonly string[];
		singleOrganizationMismatch: (ids: readonly unknown[]) => boolean;
	},
): HumanMcpSelectionResult {
	const invalid = (reason: string): HumanMcpSelectionResult => ({
		ok: false,
		unavailable: false,
		reason,
	});
	if (!decision.allowed) {
		const { reason } = decision;
		if (
			reason === "provider_unavailable" ||
			reason === "provider_timeout" ||
			reason === "grant_store_busy"
		)
			return { ok: false, unavailable: true, reason };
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
	)
		return invalid("selection_mismatch");
	const effectiveScopes = decision.effectiveScopes;
	if (effectiveScopes === undefined)
		return { ok: false, unavailable: true, reason: "grant_check_failed" };
	if (
		effectiveScopes.length === 0 ||
		effectiveScopes.some((scope) => !scopes.includes(scope))
	)
		return invalid("scope_missing");
	const selection: MultiOrgMcpSelection = {
		consentRevision,
		organizations: decision.organizations,
		effectiveScopes,
		allowedTools: decision.allowedTools ?? null,
	};
	return { ok: true, selection };
}
