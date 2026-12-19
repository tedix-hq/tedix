import type { AggregateTediEntry } from "./mcp/aggregate-tedis-shared";
import type { CallerIdentity } from "./mcp/server-context";
import { getApiClient } from "./lib/api-client";
import { setBoundedExpiringCacheEntry } from "./lib/bounded-cache";
import { withStepBudget } from "./lib/step-budget";
import { requestPhaseTimings } from "./mcp/phase-timings";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "./upstream";

/**
 * The calling tedi's own slug, or null when it may not call its skills here.
 * A tedi calls the gateway on every step, and the uncached lookup waited 2.4 s
 * for an API database connection on 19 Dec 2026, past the 4 s pre-tool
 * deadline. Fresh answers are reused; stale ones are served while one
 * background read refreshes them, so a paused tedi still drops within minutes.
 * Failed reads are never kept.
 */
const selfTediCache = new Map<
	string,
	{ slug: string | null; cachedAt: number; expiresAt: number }
>();
const selfTediInFlight = new Map<string, Promise<string | null>>();
const SELF_TEDI_FRESH_MS = 30 * 1000;
const SELF_TEDI_MAX_STALE_MS = 5 * 60 * 1000;
const SELF_TEDI_CACHE_MAX_ENTRIES = 200;
/** Time kept for the rest of the catalog build when the lookup is cold. */
const SELF_TEDI_DEADLINE_RESERVE_MS = 1_000;

function loadSelfTediSlug(
	key: string,
	tediId: string,
	organizationId: string,
	env: CloudflareEnv,
): Promise<string | null> {
	const pending = selfTediInFlight.get(key);
	if (pending) return pending;
	const client = getApiClient({
		serviceFetch: env.API_SERVICE,
		orgId: organizationId,
	});
	const load = withStepBudget(
		"aggregate_self_tedi",
		UPSTREAM_ATTEMPT_TIMEOUT_MS,
		client.tedis.get({ tediId }),
	).then((tedi) => {
		const slug =
			tedi.id === tediId &&
			tedi.organizationId === organizationId &&
			tedi.status === "active" &&
			tedi.runtimeState !== "archived" &&
			tedi.slug
				? tedi.slug
				: null;
		const cachedAt = Date.now();
		setBoundedExpiringCacheEntry(
			selfTediCache,
			key,
			{ slug, cachedAt, expiresAt: cachedAt + SELF_TEDI_MAX_STALE_MS },
			SELF_TEDI_CACHE_MAX_ENTRIES,
		);
		return slug;
	});
	selfTediInFlight.set(key, load);
	void load
		.catch(() => {})
		.finally(() => {
			if (selfTediInFlight.get(key) === load) selfTediInFlight.delete(key);
		});
	return load;
}

async function selfTediSlug(
	tediId: string,
	organizationId: string,
	env: CloudflareEnv,
	ctx: ExecutionContext | undefined,
): Promise<string | null> {
	const key = `${organizationId}:${tediId}`;
	const cached = selfTediCache.get(key);
	if (cached && cached.expiresAt > Date.now()) {
		if (Date.now() - cached.cachedAt >= SELF_TEDI_FRESH_MS) {
			const refresh = loadSelfTediSlug(key, tediId, organizationId, env).catch(
				() => null,
			);
			ctx?.waitUntil(refresh);
		}
		return cached.slug;
	}
	const load = loadSelfTediSlug(key, tediId, organizationId, env);
	// A late answer still warms the cache for the next call.
	ctx?.waitUntil(load.catch(() => null));
	const budgetMs = Math.min(
		UPSTREAM_ATTEMPT_TIMEOUT_MS,
		(ctx &&
			requestPhaseTimings(ctx).preToolBudgetMs(
				SELF_TEDI_DEADLINE_RESERVE_MS,
			)) ??
			UPSTREAM_ATTEMPT_TIMEOUT_MS,
	);
	try {
		return await withStepBudget(
			"aggregate_self_tedi_wait",
			budgetMs,
			load,
			undefined,
			"warn",
		);
	} catch {
		console.warn(
			"[MCP] Self-skill lookup failed; using configured tedi entries",
		);
		return null;
	}
}

/** Configured peers must not determine whether a tedi can call its own skills. */
export async function withSelfTediSkills(input: {
	entries: AggregateTediEntry[] | undefined;
	caller: CallerIdentity | undefined;
	organizationId: string | null | undefined;
	env: CloudflareEnv;
	ctx?: ExecutionContext;
}): Promise<AggregateTediEntry[] | undefined> {
	const { entries, caller, organizationId, env, ctx } = input;
	if (
		!entries ||
		caller?.authType !== "tedi" ||
		!caller.tediId ||
		!organizationId ||
		caller.organizationId !== organizationId
	)
		return entries;
	const slug = await selfTediSlug(caller.tediId, organizationId, env, ctx);
	if (
		!slug ||
		entries.some(
			(entry) =>
				entry.slug === slug ||
				(entry.namespace ?? entry.slug).replace(/[^a-zA-Z0-9_]/g, "_") ===
					slug.replace(/[^a-zA-Z0-9_]/g, "_"),
		)
	)
		return entries;
	return [
		...entries,
		{
			slug,
			tediId: caller.tediId,
			organizationId,
			runtimeKind: "agent",
			selfSkillsOnly: true,
		},
	];
}
