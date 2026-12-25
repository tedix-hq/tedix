import { Buffer } from "node:buffer";
import type { ApiClient } from "../lib/api-client";
import { setBoundedCacheEntry } from "../lib/bounded-cache";
import { foregroundResponseReady } from "../foreground-response";
import { withStepBudget } from "../lib/step-budget";
import { TIMED_OUT, waitWithin } from "../lib/step-budget-deadline";
import { createMcpLogger } from "../log";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "../upstream";
import { requestPhaseTimings } from "./phase-timings";
import {
	breakerIsOpen,
	type CachedSkillSummary,
	projectSkillSummary,
	recordSkillSummaryBatchFailure,
	recordSkillSummaryFailure,
	recordSkillSummarySuccess,
	SKILL_SUMMARY_CACHE_TTL_MS,
} from "./skill-summary-helpers";

export { SKILL_INDEX_CACHE_HINT } from "./skill-summary-helpers";

const log = createMcpLogger("mcp.skill_cache");
const SKILL_SUMMARY_NEGATIVE_CACHE_TTL_MS = 30_000;
const SKILL_SUMMARY_FETCH_TIMEOUT_MS = 2_500;
const MAX_SKILL_SUMMARY_CACHE_ENTRIES = 500;
/** Oldest summaries that may describe a tool while a refresh runs. */
const SKILL_SUMMARY_MAX_STALE_MS = 60 * 60_000;
/**
 * Longest a `tools/call` waits for summaries this isolate has never loaded.
 * On 25 Dec 2026 five calls with sign-in and catalog ready were refused at the
 * pre-tool deadline because this optional text came from a cold apps/api.
 */
export const SKILL_SUMMARY_PRE_TOOL_WAIT_MS = 1_000;
/** Time left to register and start the tool after that wait. */
const SKILL_SUMMARY_PRE_TOOL_RESERVE_MS = 1_000;
/**
 * Budget for one batched `skills.listSummariesByApps` call.
 *
 * A shorter budget (8s) timed out on aggregate rebuilds that landed on a cold
 * isolate — the batch was correct, its budget was not.
 *
 * The right number is the one this repo already stands behind for "one apps/api
 * call that may land on a cold isolate": {@link UPSTREAM_ATTEMPT_TIMEOUT_MS}.
 * That constant is calibrated against apps/api cold-start cost, and this
 * call is exactly that shape — one invocation, one org-scoped D1 read chunked at
 * 50 app ids. Importing it rather than copying a literal means the two move
 * together: whoever earns the right to bring the upstream deadline back down
 * brings this down with it.
 *
 * Where the 12s can actually be spent — this is foreground, not background.
 * `AGGREGATE_JOIN_DEADLINE_MS` (8s) bounds waiting on the aggregate *surface*,
 * but skill enrichment runs later, in `buildMcpServer` on the request path
 * (`buildServerInstructions` and `enrichToolsWithSkills`), so it is not covered
 * by that deadline. A `tools/call` stops waiting earlier (see
 * {@link SKILL_SUMMARY_PRE_TOOL_WAIT_MS}). For other methods worst-case
 * foreground therefore rises from 8+8=16s to 8+12=20s, still comfortably inside the MCP client's 60s negotiation probe —
 * the budget a real negotiation timeout actually blew. Both call sites share one cache key (`limit: 50`), so a
 * request pays this at most once.
 *
 * A slower timeout is only safe because a failing upstream now stops being
 * re-asked after one batch — see {@link recordSkillSummaryBatchFailure}.
 */
export const SKILL_SUMMARY_BATCH_FETCH_TIMEOUT_MS = UPSTREAM_ATTEMPT_TIMEOUT_MS;

// Isolate-local only: a Cache API lookup can stall before the API fallback
// even starts, so cold misses go straight to the bounded API call.
const skillSummaryCache = new Map<
	string,
	{
		summaries: CachedSkillSummary[];
		expiresAt: number;
		/** When the summaries were loaded; absent after a failed first load. */
		loadedAt?: number;
	}
>();

function cacheSkillSummaries(
	key: string,
	value: {
		summaries: CachedSkillSummary[];
		expiresAt: number;
		loadedAt?: number;
	},
): void {
	setBoundedCacheEntry(
		skillSummaryCache,
		key,
		value,
		MAX_SKILL_SUMMARY_CACHE_ENTRIES,
	);
}

function skillSummaryCacheKey(params: {
	appId: string;
	orgId: string | undefined;
	tediId?: string;
	limit?: number;
}): string {
	return JSON.stringify({
		appId: params.appId,
		// skills.listByApp is org-scoped server-side (requireOrgId on the
		// X-Tedix-Org-Id the apiClient was built with). Shared base apps are
		// aggregated by many orgs under the same appId, so omitting the org
		// here would serve one org's skill summaries to another org's
		// enrichment on the same isolate.
		orgId: params.orgId ?? "no-org",
		tediId: params.tediId ?? "",
		limit: params.limit ?? null,
	});
}

function measureSkillSummaryPayload(
	organizationId: string | undefined,
	summaries: CachedSkillSummary[] | Record<string, CachedSkillSummary[]>,
	appCount: number,
): void {
	// Measure the same UTF-8 JSON body the former Cache API tier would store.
	log.info("Measured skill cache payload", {
		event: "skill_cache.payload_measured",
		organizationId,
		appCount,
		payloadBytes: Buffer.byteLength(JSON.stringify(summaries)),
	});
}

export async function getCachedSkillSummaries(params: {
	apiClient: ApiClient;
	appId: string;
	/**
	 * Org the apiClient authenticates as (X-Tedix-Org-Id) — required in the
	 * cache key because listByApp results are org-scoped. Required-but-
	 * undefinable so every call site states it explicitly; undefined callers
	 * share one "no-org" bucket, which resolves identically server-side.
	 */
	orgId: string | undefined;
	tediId?: string;
	limit?: number;
}): Promise<CachedSkillSummary[]> {
	const key = skillSummaryCacheKey(params);
	const now = Date.now();
	const cached = skillSummaryCache.get(key);
	if (cached && cached.expiresAt > now) {
		return cached.summaries;
	}

	// Upstream is known-unhealthy: skip the doomed round-trip entirely. These
	// summaries are optional, and the alternative is paying the full timeout once
	// per app across the whole fan-out.
	if (breakerIsOpen()) return [];

	try {
		const result = await withTimeout(
			params.apiClient.skills.listByApp({
				appId: params.appId,
				tediId: params.tediId,
				summaryOnly: true,
				...(params.limit ? { limit: params.limit } : {}),
			}),
			SKILL_SUMMARY_FETCH_TIMEOUT_MS,
			`skills.listByApp(${params.appId})`,
		);
		const summaries = (result.summaries ?? []).map(projectSkillSummary);
		measureSkillSummaryPayload(params.orgId, summaries, 1);
		recordSkillSummarySuccess();
		cacheSkillSummaries(key, {
			summaries,
			expiresAt: Date.now() + SKILL_SUMMARY_CACHE_TTL_MS,
		});
		return summaries;
	} catch (error) {
		recordSkillSummaryFailure();
		if (cached) return cached.summaries;
		console.warn(
			`[MCP] Optional skill summary lookup skipped for ${params.appId}:`,
			error instanceof Error ? error.message : error,
		);
		cacheSkillSummaries(key, {
			summaries: [],
			expiresAt: Date.now() + SKILL_SUMMARY_NEGATIVE_CACHE_TTL_MS,
		});
		return [];
	}
}

/**
 * Batched {@link getCachedSkillSummaries}: one `skills.listSummariesByApps` call
 * for every cache-missing app instead of one `listByApp` per app.
 *
 * This fixes the fan-out itself, not just its blast radius: a cold apps/api
 * invocation burns seconds of CPU (the `worker-app` graph is evaluated per
 * isolate), so collapsing one request per app into one request removes a cold
 * isolate initialisation per app per rebuild.
 *
 * A cache hit never reaches the API, and an open breaker returns `[]` for
 * the remaining apps without a round trip.
 *
 * With `ctx`, expired summaries are served at once and refreshed after the
 * response. A `tools/call` waits only {@link SKILL_SUMMARY_PRE_TOOL_WAIT_MS} for
 * apps with no summaries; the load then finishes in the background, so the
 * next call has them.
 */
export async function getCachedSkillSummariesForApps(params: {
	apiClient: ApiClient;
	appIds: string[];
	orgId: string | undefined;
	tediId?: string;
	limit?: number;
	ctx?: Pick<ExecutionContext, "waitUntil">;
}): Promise<Map<string, CachedSkillSummary[]>> {
	const { ctx } = params;
	const now = Date.now();
	const out = new Map<string, CachedSkillSummary[]>();
	const missing: string[] = [];
	const stale: string[] = [];

	for (const appId of new Set(params.appIds.filter(Boolean))) {
		const key = skillSummaryCacheKey({ ...params, appId });
		const cached = skillSummaryCache.get(key);
		if (cached && cached.expiresAt > now) {
			out.set(appId, cached.summaries);
			continue;
		}
		if (
			ctx &&
			cached?.loadedAt !== undefined &&
			now - cached.loadedAt < SKILL_SUMMARY_MAX_STALE_MS
		) {
			out.set(appId, cached.summaries);
			stale.push(appId);
			// One refresh at a time: later requests use this copy meanwhile.
			cached.expiresAt = now + SKILL_SUMMARY_NEGATIVE_CACHE_TTL_MS;
			continue;
		}
		missing.push(appId);
	}

	if (ctx && stale.length > 0 && !breakerIsOpen()) {
		// The response comes first: its own checks may need the same API isolate.
		ctx.waitUntil(
			(foregroundResponseReady(ctx) ?? Promise.resolve()).then(() =>
				loadSkillSummaryBatch(params, stale),
			),
		);
	}
	if (missing.length === 0) return out;
	if (breakerIsOpen()) {
		for (const appId of missing) out.set(appId, []);
		return out;
	}

	const load = loadSkillSummaryBatch(params, missing);
	const budgetMs =
		ctx &&
		requestPhaseTimings(ctx).preToolBudgetMs(SKILL_SUMMARY_PRE_TOOL_RESERVE_MS);
	let loaded: Map<string, CachedSkillSummary[]> | typeof TIMED_OUT;
	if (ctx && budgetMs !== undefined) {
		ctx.waitUntil(load);
		loaded = await waitWithin(
			load,
			Math.min(SKILL_SUMMARY_PRE_TOOL_WAIT_MS, budgetMs),
		);
	} else loaded = await load;
	for (const appId of missing)
		out.set(appId, loaded === TIMED_OUT ? [] : (loaded.get(appId) ?? []));
	return out;
}

/** Load one batch into the cache. A failure keeps any earlier summaries. */
async function loadSkillSummaryBatch(
	params: {
		apiClient: ApiClient;
		orgId: string | undefined;
		tediId?: string;
		limit?: number;
	},
	appIds: string[],
): Promise<Map<string, CachedSkillSummary[]>> {
	const out = new Map<string, CachedSkillSummary[]>();
	try {
		const result = await withTimeout(
			params.apiClient.skills.listSummariesByApps({
				appIds,
				tediId: params.tediId,
				...(params.limit ? { limit: params.limit } : {}),
			}),
			SKILL_SUMMARY_BATCH_FETCH_TIMEOUT_MS,
			`skills.listSummariesByApps(${appIds.length} apps)`,
		);
		const byApp = Object.fromEntries(
			Object.entries(result.summariesByApp ?? {}).map(([appId, summaries]) => [
				appId,
				summaries.map(projectSkillSummary),
			]),
		);
		measureSkillSummaryPayload(params.orgId, byApp, appIds.length);
		recordSkillSummarySuccess();
		const loadedAt = Date.now();
		for (const appId of appIds) {
			const summaries = byApp[appId] ?? [];
			cacheSkillSummaries(skillSummaryCacheKey({ ...params, appId }), {
				summaries,
				expiresAt: loadedAt + SKILL_SUMMARY_CACHE_TTL_MS,
				loadedAt,
			});
			out.set(appId, summaries);
		}
	} catch (error) {
		recordSkillSummaryBatchFailure();
		console.warn(
			`[MCP] Optional skill summary batch skipped for ${appIds.length} app(s):`,
			error instanceof Error ? error.message : error,
		);
		// Hold the batch for 30s so a failing upstream is not re-asked per app,
		// and degrade to the earlier summaries or none — they are optional.
		for (const appId of appIds) {
			const key = skillSummaryCacheKey({ ...params, appId });
			const earlier = skillSummaryCache.get(key);
			const summaries = earlier?.summaries ?? [];
			cacheSkillSummaries(key, {
				summaries,
				expiresAt: Date.now() + SKILL_SUMMARY_NEGATIVE_CACHE_TTL_MS,
				loadedAt: earlier?.loadedAt,
			});
			out.set(appId, summaries);
		}
	}
	return out;
}

/**
 * Run one direct `skills.*` list call under the skill-cache discipline: the
 * per-app fetch budget ({@link SKILL_SUMMARY_FETCH_TIMEOUT_MS}) plus the shared
 * circuit breaker.
 *
 * `skill-registration-snapshot.ts` reads full content from `skills.listByApp`
 * and `skills.listByOrg`, which the summary cache doesn't hold. Without a
 * budget and the breaker, a stalled apps/api skills
 * endpoint would hang every tools/list silently for its full stall, while the
 * budgeted summary paths degrade in 2.5s.
 *
 * Returns `null` when the breaker is open (upstream known-unhealthy — skip the
 * doomed round-trip; skills are optional enrichment). On the budget tripping
 * the helper has already emitted the structured diagnosis line and recorded the
 * failure toward the breaker; the raised `StepBudgetExceededError` tells the
 * caller not to retry — an immediate retry of a full-budget timeout cannot
 * succeed.
 */
export async function fetchSkillListWithBudget<T>(
	step: string,
	resource: string,
	thunk: () => Promise<T>,
): Promise<T | null> {
	if (breakerIsOpen()) return null;
	try {
		const result = await withStepBudget(
			step,
			SKILL_SUMMARY_FETCH_TIMEOUT_MS,
			thunk(),
			resource,
		);
		recordSkillSummarySuccess();
		return result;
	} catch (error) {
		recordSkillSummaryFailure();
		throw error;
	}
}

function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	label: string,
): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<never>((_, reject) => {
		timeout = setTimeout(() => {
			reject(new Error(`${label} timed out after ${timeoutMs}ms`));
		}, timeoutMs);
	});

	return Promise.race([promise, timeoutPromise]).finally(() => {
		if (timeout) clearTimeout(timeout);
	});
}

export async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	worker: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const workerCount = Math.max(1, Math.min(limit, items.length));
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (nextIndex < items.length) {
				const index = nextIndex++;
				results[index] = await worker(items[index]!);
			}
		}),
	);
	return results;
}
