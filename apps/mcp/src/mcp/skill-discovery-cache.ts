import type { ApiClient } from "../lib/api-client";
import { setBoundedExpiringCacheEntry } from "../lib/bounded-cache";
import { CACHE_TIER_BUDGET_MS } from "../lib/cache-lane-budget";
import { retryAbandonedLoad } from "../lib/request-owned-load";
import {
	StepBudgetExceededError,
	TIMED_OUT,
	waitWithin,
	withStepBudget,
} from "../lib/step-budget-deadline";
import { createMcpLogger } from "../log";
import {
	confirmGeneration,
	generationFor,
	logGenerationUnavailable,
	markerKey,
} from "./skill-discovery-generation-cache";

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
		// An unavailable invalidation fence cannot authorize a cache hit.
		logGenerationUnavailable(input.orgId, error);
		return waitForPage(load(), input.orgId);
	}
	const orgId = input.orgId;
	const now = Date.now();
	const lastPage = lastPages.get(orgId);
	const stale =
		lastPage && lastPage.expiresAt > now ? lastPage.value : undefined;
	const cached = entries.get(orgId);
	const start = () => {
		const entry = startLoad(orgId, generation, load);
		// Let the load finish after this response, so the next request in this
		// isolate gets the page even when this one stops waiting for it.
		input.ctx?.waitUntil(entry.value.catch(() => {}));
		return entry;
	};
	const canJoin =
		cached && cached.generation === generation && cached.expiresAt > now;
	const entry = canJoin ? cached : start();
	if (entry.settled) return entry.value;
	if (stale && input.ctx) return stale;
	try {
		const wait = () => waitForPage(entry.value, orgId);
		if (!canJoin) return await wait();
		return await retryAbandonedLoad(wait, () => {
			const current = entries.get(orgId);
			if (current === entry) {
				entries.delete(orgId);
				return waitForPage(start().value, orgId);
			}
			if (current?.generation === generation && current.expiresAt > Date.now())
				return waitForPage(current.value, orgId);
			// An invalidation may have changed the fence while we waited.
			return waitForPage(load(), orgId);
		});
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
	const startedAt = Date.now();
	const value = load().then(
		(page) => {
			entry.settled = true;
			entry.expiresAt = startedAt + TTL_MS;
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
		expiresAt: startedAt + LOAD_WEDGE_MS,
		settled: false,
		value,
	};
	setBoundedExpiringCacheEntry(entries, orgId, entry, MAX_ORGS);
	return entry;
}

/** Other isolates refresh their R2 marker and may serve their last page
 * while the replacement loads. */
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
