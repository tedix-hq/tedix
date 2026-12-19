import type { ApiClient } from "../lib/api-client";
import { setBoundedExpiringCacheEntry } from "../lib/bounded-cache";
import { createMcpLogger } from "../log";
import {
	CACHE_TIER_BUDGET_MS,
	StepBudgetExceededError,
	withCacheReadBudget,
	withStepBudget,
} from "../lib/step-budget";

type SkillPage = Awaited<ReturnType<ApiClient["skills"]["listByOrg"]>>;
const log = createMcpLogger("mcp.skill_discovery_cache");
const TTL_MS = 60_000;
/** How long one request waits for the org's page. */
const LOAD_BUDGET_MS = 2_500;
/**
 * After the request budget, how long the caller keeps waiting so a response
 * that arrived while other code held the isolate can still be delivered.
 */
const LOAD_GRACE_MS = 50;
/**
 * How long the shared load may run. A request budget that trips does not stop
 * it: a busy isolate (a 3.9 s CPU tool ranking on 18 Dec 2026) can hold up the
 * reply of a 0.7 s API call past 2.5 s, and the page should still be cached
 * for the next request.
 */
const LOAD_WEDGE_MS = 15_000;
const GENERATION_TTL_MS = 5_000;
// A cold join covers both the read-lane wait and the R2 head. Otherwise a
// queued, healthy read can send every joiner to its own live API fallback.
const GENERATION_COLD_WAIT_MS = 2 * CACHE_TIER_BUDGET_MS;
const GENERATION_REFRESH_WAIT_MS = 250;
const GENERATION_STALE_MS = 60_000;
const MAX_ORGS = 300;
/** Longest a superseded page may stand in while its replacement loads. */
const STALE_PAGE_MS = 10 * 60_000;
interface PageEntry {
	generation: string;
	expiresAt: number;
	settled: boolean;
	value: Promise<SkillPage>;
}
const entries = new Map<string, PageEntry>();
/**
 * The last page this isolate loaded per org. When the generation changes or
 * the page expires, requests that can defer work return it at once and the
 * replacement loads in the background, so a slow API call no longer turns
 * into missing skill rows. A local write clears it.
 */
const lastPages = new Map<string, { value: SkillPage; expiresAt: number }>();

/**
 * Each isolate reuses an org's confirmed generation for five seconds and
 * refreshes it in the background halfway through, so busy isolates do not
 * await the R2 head. When a refresh is slow or fails, callers continue with
 * the generation confirmed within the last minute; a write in this isolate
 * replaces it. Without one, a failed read still fails closed.
 */
interface GenerationState {
	value?: string;
	freshUntil: number;
	refreshAt: number;
	/** End of the stale window; expired states are pruned. */
	expiresAt: number;
	pending?: Promise<string>;
}
const generations = new Map<string, GenerationState>();

function markerKey(orgId: string): string {
	return `skill-discovery/v1/${encodeURIComponent(orgId)}`;
}

function emptyGeneration(now: number): GenerationState {
	return {
		freshUntil: 0,
		refreshAt: 0,
		expiresAt: now + GENERATION_STALE_MS,
	};
}

function confirmGeneration(
	orgId: string,
	value: string,
	confirmedAt: number,
	state = emptyGeneration(confirmedAt),
): void {
	state.value = value;
	state.freshUntil = confirmedAt + GENERATION_TTL_MS;
	state.refreshAt = confirmedAt + GENERATION_TTL_MS / 2;
	state.expiresAt = confirmedAt + GENERATION_STALE_MS;
	setBoundedExpiringCacheEntry(generations, orgId, state, MAX_ORGS);
}

function refreshGeneration(
	bucket: R2Bucket,
	orgId: string,
	state: GenerationState,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<string> {
	if (state.pending) return state.pending;
	const pending = withCacheReadBudget(
		"skill_discovery_generation_read",
		async () => {
			const startedAt = Date.now();
			const marker = await bucket.head(markerKey(orgId));
			return { value: marker?.etag ?? "initial", startedAt };
		},
		undefined,
		state.value === undefined ? "error" : "warn",
		ctx,
		"r2_head",
		undefined,
		LOAD_WEDGE_MS,
	)
		.then(({ value, startedAt }) => {
			if (generations.get(orgId) === state)
				confirmGeneration(orgId, value, startedAt, state);
			return value;
		})
		.finally(() => {
			if (state.pending === pending) state.pending = undefined;
		});
	state.pending = pending;
	return pending;
}

async function generationFor(
	env: CloudflareEnv,
	orgId: string,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<string> {
	if (!env.AGGREGATE_CACHE) return "local";
	const now = Date.now();
	let state = generations.get(orgId);
	if (!state || state.expiresAt <= now) {
		state = emptyGeneration(now);
		setBoundedExpiringCacheEntry(generations, orgId, state, MAX_ORGS);
	}
	if (state.value !== undefined && now < state.freshUntil) {
		if (ctx && now >= state.refreshAt && !state.pending)
			ctx.waitUntil(
				refreshGeneration(env.AGGREGATE_CACHE, orgId, state, ctx).catch(
					() => {},
				),
			);
		return state.value;
	}
	const read = refreshGeneration(env.AGGREGATE_CACHE, orgId, state, ctx);
	const waitMs =
		state.value === undefined
			? GENERATION_COLD_WAIT_MS
			: GENERATION_REFRESH_WAIT_MS;
	try {
		// Like the shared cache read, start the caller's clock after a yield;
		// synchronous catalog work before the head must not consume its budget.
		const value = await waitWithin(read, waitMs, "after_yield");
		if (value !== TIMED_OUT) return value;
		ctx?.waitUntil(read.catch(() => {}));
		throw new StepBudgetExceededError(
			"skill_discovery_generation_read",
			waitMs,
		);
	} catch (error) {
		if (
			state.value === undefined ||
			Date.now() >= state.expiresAt ||
			generations.get(orgId) !== state
		)
			throw error;
		log.warn("Skill discovery served the last confirmed generation", {
			event: "skill_discovery.generation_stale_served",
			organizationId: orgId,
			reason: error instanceof StepBudgetExceededError ? "slow" : "failed",
			outcome: "ok",
		});
		return state.value;
	}
}

/** Shared org-visible rows only. Authorization and tool projections stay request-local. */
export async function getCachedOrgSkillDiscovery(input: {
	apiClient: ApiClient;
	orgId: string | undefined;
	env: CloudflareEnv;
	ctx?: Pick<ExecutionContext, "waitUntil">;
}): Promise<SkillPage> {
	const load = () =>
		withStepBudget(
			"skill_discovery_load",
			LOAD_WEDGE_MS,
			input.apiClient.skills.listByOrg({
				visibility: "org",
				summary: true,
				excludeDrafts: true,
				limit: 200,
			}),
			input.orgId,
			"warn",
			{ phase: "shared_load" },
		);
	// An unresolved identity must never populate a shared organization bucket.
	if (!input.orgId) return waitForPage(load(), undefined);
	let generation: string;
	try {
		generation = await generationFor(input.env, input.orgId, input.ctx);
	} catch (error) {
		// An unavailable invalidation fence cannot authorize a cache hit. Log the
		// class only: storage errors can echo keys or request details.
		log.warn("Skill discovery generation unavailable", {
			event: "skill_discovery.generation_unavailable",
			organizationId: input.orgId,
			errorClass:
				error instanceof Error ? error.constructor.name : typeof error,
			outcome: "unavailable",
		});
		return waitForPage(load(), input.orgId);
	}
	const orgId = input.orgId;
	const now = Date.now();
	const lastPage = lastPages.get(orgId);
	const stale =
		lastPage && lastPage.expiresAt > now ? lastPage.value : undefined;
	const cached = entries.get(orgId);
	let entry: PageEntry;
	if (cached && cached.generation === generation && cached.expiresAt > now) {
		if (cached.settled) return cached.value;
		entry = cached;
	} else {
		entry = startLoad(orgId, generation, load);
		// Let the load finish after this response, so the next request in this
		// isolate gets the page even when this one stops waiting for it.
		input.ctx?.waitUntil(entry.value.catch(() => {}));
	}
	if (stale && input.ctx) return stale;
	try {
		return await waitForPage(entry.value, orgId);
	} catch (error) {
		if (!stale) throw error;
		log.warn("Skill discovery served the last loaded page", {
			event: "skill_discovery.page_stale_served",
			organizationId: orgId,
			step: "skill_discovery_load",
			reason: error instanceof StepBudgetExceededError ? "slow" : "failed",
			outcome: "ok",
		});
		return stale;
	}
}

const TIMED_OUT = Symbol("timed out");

async function waitWithin<T>(
	pending: Promise<T>,
	ms: number,
	start: "now" | "after_yield" = "now",
): Promise<T | typeof TIMED_OUT> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
		const arm = () => {
			timer = setTimeout(() => resolve(TIMED_OUT), ms);
		};
		if (start === "after_yield") timer = setTimeout(arm, 0);
		else arm();
	});
	try {
		return await Promise.race([pending, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Wait up to the request budget for a page; the load itself keeps running.
 * Workers stop the clock while code runs, so a budget timer that fires after
 * a long synchronous stretch cannot tell a slow API from a busy isolate. The
 * caller gets a short grace for a reply that is already queued, and a miss is
 * a warning: the caller falls back, and the shared load still fills the cache.
 */
async function waitForPage(
	page: Promise<SkillPage>,
	orgId: string | undefined,
): Promise<SkillPage> {
	const waitStartedAt = Date.now();
	const result = await waitWithin(page, LOAD_BUDGET_MS);
	if (result !== TIMED_OUT) return result;
	const graced = await waitWithin(page, LOAD_GRACE_MS);
	if (graced !== TIMED_OUT) return graced;
	log.warn("Skill discovery page not ready within the request budget", {
		event: "skill_discovery.load_deferred",
		organizationId: orgId,
		step: "skill_discovery_load",
		budgetMs: LOAD_BUDGET_MS,
		durationMs: Date.now() - waitStartedAt,
		outcome: "unavailable",
	});
	throw new StepBudgetExceededError("skill_discovery_load", LOAD_BUDGET_MS);
}

function startLoad(
	orgId: string,
	generation: string,
	load: () => Promise<SkillPage>,
): PageEntry {
	const value = load().then(
		(page) => {
			entry.settled = true;
			// A write in this isolate during the load drops the entry; its
			// pre-write rows must not become the stand-in page either.
			if (entries.get(orgId) === entry)
				setBoundedExpiringCacheEntry(
					lastPages,
					orgId,
					{ value: page, expiresAt: Date.now() + STALE_PAGE_MS },
					MAX_ORGS,
				);
			return page;
		},
		(error: unknown) => {
			if (entries.get(orgId) === entry) entries.delete(orgId);
			throw error;
		},
	);
	const entry: PageEntry = {
		generation,
		expiresAt: Date.now() + TTL_MS,
		settled: false,
		value,
	};
	setBoundedExpiringCacheEntry(entries, orgId, entry, MAX_ORGS);
	return entry;
}

/** R2 reaches every isolate; readers observe skill writes within five seconds,
 * or within a minute while the marker read is slow. Other isolates may answer
 * one more request from their last page while the new one loads. */
export async function invalidateOrgSkillDiscovery(
	env: CloudflareEnv,
	orgId: string,
): Promise<void> {
	entries.delete(orgId);
	lastPages.delete(orgId);
	let generation = "local";
	try {
		if (env.AGGREGATE_CACHE) {
			// Keep unique marker bodies for older workers still reading the body.
			const marker = await withStepBudget(
				"skill_discovery_generation_write",
				CACHE_TIER_BUDGET_MS,
				env.AGGREGATE_CACHE.put(markerKey(orgId), crypto.randomUUID()),
			);
			if (!marker)
				throw new Error("Skill discovery generation was not written");
			generation = marker.etag;
		}
	} finally {
		// A discovery request can refill the cache while the marker write is pending.
		entries.delete(orgId);
	}
	// A fresh state drops any older read still in flight in this isolate.
	confirmGeneration(orgId, generation, Date.now());
}
