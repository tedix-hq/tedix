import { getApiClient } from "./lib/api-client";
import { setBoundedExpiringCacheEntry } from "./lib/bounded-cache";
import { hashAggregateCacheKey } from "./lib/cache-key-hash";
import {
	runCacheWrite,
	withCacheReadBudget,
	withStepBudget,
} from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
import type { AggregateTediEntry } from "./mcp/aggregate-tedis";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "./upstream";

const log = createMcpLogger("mcp.router");

/**
 * In-memory cache for user→tedi resolution.
 * Key: `${orgId}:${descopeUserId}`, Value: { tediId, expiresAt }
 *
 * This maps human callers (OAuth tokens with userId but no tediId) to their
 * primary tedi in the organization, so memory/cognitive tools work seamlessly
 * for both tedi service tokens and human users.
 */
const userTediCache = new Map<string, { tediId: string; expiresAt: number }>();
const USER_TEDI_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const USER_TEDI_CACHE_MAX_ENTRIES = 200;
const ROSTER_PAGE_SIZE = 100;
const MAX_ROSTER_PAGES = 10;

/**
 * Resolve the primary tedi for a human user in an organization.
 *
 * Looks up tedis by descopeUserId match, falling back to the org's default
 * org-scoped tedi if no personal tedi exists.
 *
 * Returns null if no tedi can be resolved.
 */
export async function resolvePrimaryTedi(
	env: CloudflareEnv,
	descopeUserId: string,
	organizationId: string,
): Promise<string | null> {
	const cacheKey = `${organizationId}:${descopeUserId}`;

	// Check cache
	const cached = userTediCache.get(cacheKey);
	if (cached && cached.expiresAt > Date.now()) {
		return cached.tediId;
	}

	try {
		const client = getApiClient({
			serviceFetch: env.API_SERVICE,
			orgId: organizationId,
		});
		// The roster is sorted by slug, so the person's own tedi can be on a
		// later page. Fall back to a shared tedi only after a complete scan.
		// Resolution strategy:
		// 1. Personal tedi owned by this user (descopeUserId/ownerUserId match)
		// 2. First org-scoped tedi (shared identity for the organization)
		type RosterTedi = Awaited<
			ReturnType<typeof client.tedis.list>
		>["data"][number];
		let personalTedi: RosterTedi | undefined;
		let orgTedi: RosterTedi | undefined;
		let seen = 0;
		let offset = 0;
		for (let pageNumber = 1; pageNumber <= MAX_ROSTER_PAGES; pageNumber++) {
			const page = await withStepBudget(
				"primary_tedi_roster_page",
				UPSTREAM_ATTEMPT_TIMEOUT_MS,
				client.tedis.list({
					limit: ROSTER_PAGE_SIZE,
					offset,
					status: "active",
				}),
			);
			const tedis = page.data ?? [];
			seen += tedis.length;
			personalTedi = tedis.find(
				(t) =>
					(t.descopeUserId === descopeUserId ||
						t.ownerUserId === descopeUserId) &&
					t.status === "active",
			);
			if (personalTedi) break;
			orgTedi ??= tedis.find(
				(t) => t.scope === "organization" && t.status === "active",
			);
			if (!page.pagination?.hasMore || tedis.length === 0) break;
			if (pageNumber === MAX_ROSTER_PAGES) {
				log.warn("Primary tedi roster page limit reached", {
					event: "router.primary_tedi_roster_page_limit",
					tediCount: seen,
				});
				return null;
			}
			offset += tedis.length;
		}

		const resolved = personalTedi ?? orgTedi;
		if (!resolved) {
			log.warn("No primary tedi found", {
				event: "router.primary_tedi_not_found",
				tediCount: seen,
			});
			return null;
		}

		setBoundedExpiringCacheEntry(
			userTediCache,
			cacheKey,
			{ tediId: resolved.id, expiresAt: Date.now() + USER_TEDI_CACHE_TTL_MS },
			USER_TEDI_CACHE_MAX_ENTRIES,
		);

		return resolved.id;
	} catch (error) {
		log.warn("Primary tedi resolution failed", {
			event: "router.primary_tedi_resolution_failed",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		return null;
	}
}

type RuntimeMetaRow = {
	slug: string;
	id: string;
	organizationId: string;
	runtimeKind: string;
	runtimeState: string;
	status: string | null;
};

/**
 * Runtime meta by slug set. Every aggregate surface build hydrates the same
 * operator-authored slug list. The read is awaited before a tool call can
 * start, and on a busy isolate it waited over 20 s (17 Dec 2026), past the
 * 4 s pre-tool deadline. So a request waits for it only when no copy exists:
 *
 *  - Fresh (under 30 s): served from this isolate.
 *  - Stale (under 5 min): served at once while one background refresh runs,
 *    so paused or archived tedis still drop within minutes.
 *  - Not in this isolate: read from the colo's Workers Cache API copy, so a
 *    cold isolate does not repeat the API call.
 *
 * Failed loads are never kept, so the fail-safe still applies on an outage.
 */
const runtimeMetaCache = new Map<
	string,
	{ rows: RuntimeMetaRow[]; cachedAt: number; expiresAt: number }
>();
const runtimeMetaInFlight = new Map<string, Promise<RuntimeMetaRow[]>>();
export const RUNTIME_META_FRESH_MS = 30 * 1000;
export const RUNTIME_META_MAX_STALE_MS = 5 * 60 * 1000;
const RUNTIME_META_CACHE_MAX_ENTRIES = 100;
const RUNTIME_META_CACHED_AT_HEADER = "X-Tedix-Runtime-Meta-Cached-At";

function runtimeMetaRequest(key: string): Request {
	return new Request(
		`https://aggregate-cache.mcp.tedix.internal/v1/tedi-runtime-meta/${hashAggregateCacheKey(key)}`,
	);
}

function rememberRuntimeMeta(
	key: string,
	rows: RuntimeMetaRow[],
	cachedAt: number,
): void {
	setBoundedExpiringCacheEntry(
		runtimeMetaCache,
		key,
		{ rows, cachedAt, expiresAt: cachedAt + RUNTIME_META_MAX_STALE_MS },
		RUNTIME_META_CACHE_MAX_ENTRIES,
	);
}

async function readSharedRuntimeMeta(
	key: string,
	ctx?: ExecutionContext,
): Promise<{ rows: RuntimeMetaRow[]; cachedAt: number } | null> {
	try {
		if (typeof caches === "undefined" || !caches.default) return null;
		const hit = await withCacheReadBudget(
			"tedi_runtime_meta_l2_read",
			() => caches.default.match(runtimeMetaRequest(key)),
			undefined,
			"warn",
			ctx,
		);
		if (!hit) return null;
		const cachedAt = Number(hit.headers.get(RUNTIME_META_CACHED_AT_HEADER));
		if (
			!Number.isFinite(cachedAt) ||
			Date.now() - cachedAt >= RUNTIME_META_MAX_STALE_MS
		) {
			void hit.body?.cancel().catch(() => {});
			return null;
		}
		return { rows: (await hit.json()) as RuntimeMetaRow[], cachedAt };
	} catch {
		// Fail open: a slow or broken cache tier falls through to the API.
		return null;
	}
}

function startRuntimeMetaLoad(
	key: string,
	slugs: string[],
	env: CloudflareEnv,
	ctx: ExecutionContext | undefined,
	step: string,
): Promise<RuntimeMetaRow[]> {
	const pending = runtimeMetaInFlight.get(key);
	if (pending) return pending;
	const load = fetchRuntimeMeta(slugs, env, step).then((rows) => {
		const cachedAt = Date.now();
		rememberRuntimeMeta(key, rows, cachedAt);
		if (typeof caches !== "undefined" && caches.default) {
			const write = runCacheWrite(
				"tedi_runtime_meta_l2_write",
				() =>
					caches.default.put(
						runtimeMetaRequest(key),
						new Response(JSON.stringify(rows), {
							headers: {
								"Content-Type": "application/json",
								"Cache-Control": `max-age=${RUNTIME_META_MAX_STALE_MS / 1000}`,
								[RUNTIME_META_CACHED_AT_HEADER]: String(cachedAt),
							},
						}),
					),
				{ ctx },
			).catch(() => {});
			ctx?.waitUntil(write);
		}
		return rows;
	});
	runtimeMetaInFlight.set(key, load);
	void load
		.catch(() => {})
		.finally(() => {
			if (runtimeMetaInFlight.get(key) === load)
				runtimeMetaInFlight.delete(key);
		});
	return load;
}

/** Serve `rows`, refreshing them in the background once they are stale. */
function serveRuntimeMeta(
	key: string,
	entry: { rows: RuntimeMetaRow[]; cachedAt: number },
	slugs: string[],
	env: CloudflareEnv,
	ctx: ExecutionContext | undefined,
): RuntimeMetaRow[] {
	if (Date.now() - entry.cachedAt >= RUNTIME_META_FRESH_MS) {
		const refresh = startRuntimeMetaLoad(
			key,
			slugs,
			env,
			ctx,
			"aggregate_tedi_runtime_refresh",
		).catch((error: unknown) => {
			log.warn("Aggregate tedi runtime refresh failed", {
				event: "aggregate.tedi_runtime_refresh_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		});
		ctx?.waitUntil(refresh);
	}
	return entry.rows;
}

async function loadRuntimeMeta(
	slugs: string[],
	env: CloudflareEnv,
	ctx?: ExecutionContext,
): Promise<RuntimeMetaRow[]> {
	const key = [...slugs].sort().join("\n");
	const cached = runtimeMetaCache.get(key);
	if (cached && cached.expiresAt > Date.now()) {
		return serveRuntimeMeta(key, cached, slugs, env, ctx);
	}
	const pending = runtimeMetaInFlight.get(key);
	if (pending) return pending;
	const shared = await readSharedRuntimeMeta(key, ctx);
	if (shared) {
		rememberRuntimeMeta(key, shared.rows, shared.cachedAt);
		return serveRuntimeMeta(key, shared, slugs, env, ctx);
	}
	return startRuntimeMetaLoad(
		key,
		slugs,
		env,
		ctx,
		"aggregate_tedi_runtime_hydrate",
	);
}

async function fetchRuntimeMeta(
	slugs: string[],
	env: CloudflareEnv,
	step: string,
): Promise<RuntimeMetaRow[]> {
	const client = getApiClient({
		serviceFetch: env.API_SERVICE,
		orgId: "system",
	});
	// Chunk under the endpoint's input cap (and D1's bound-parameter limit) so
	// an arbitrarily large aggregate surface never overflows into the
	// transient-outage fail-safe (which would stop dropping retired tedis).
	const CHUNK = 200;
	const rows: RuntimeMetaRow[] = [];
	for (let i = 0; i < slugs.length; i += CHUNK) {
		// Budgeted: awaited on the request path with no other deadline; a wedged
		// call must degrade via the fail-safe, not hang the surface build. The
		// budget also settles the shared in-flight load for every joined caller.
		const payload = await withStepBudget(
			step,
			UPSTREAM_ATTEMPT_TIMEOUT_MS,
			client.tedis.listRuntimeMetaBySlugs({
				slugs: slugs.slice(i, i + CHUNK),
			}),
		);
		rows.push(...(payload.data as RuntimeMetaRow[]));
	}
	return rows;
}

/**
 * Hydrate D1-owned aggregate tedi fields by batched lookup. Operators only put
 * slugs in app metadata; runtime kind and credential identity are authoritative
 * in the `tedis` table. Paused/non-operational tedis are dropped so aggregate
 * MCP surfaces cannot keep advertising retired workers.
 *
 * Source-of-truth read routes through apps/api (service binding), not a direct
 * `@tedix/db` query, per the thin-edge invariant. The endpoint is cross-org by
 * design (slugs are globally unique); we send `X-Tedix-Org-Id: system`.
 *
 * Fail-safe on the API-error path (the `try` body throws or the endpoint returns
 * non-ok — a transient outage with the binding present): stamp every entry's
 * runtimeKind to `agent` so the aggregate surface stays on the only supported
 * tedi runtime kind while the API is briefly unavailable.
 */
export async function hydrateAggregateRuntimeKinds(
	entries: AggregateTediEntry[],
	env: CloudflareEnv,
	ctx?: ExecutionContext,
): Promise<AggregateTediEntry[]> {
	if (entries.length === 0) return entries;
	// Operator-authored aggregateTedis metadata may contain empty/blank slugs.
	// The endpoint's input schema rejects empty strings (z.string().min(1)), so
	// one bad row would 400 the whole batch and trip the transient-outage
	// fail-safe for every entry. Filter them out instead: empty-slug entries
	// simply stay un-hydrated (matching the old direct-D1 per-entry no-op).
	const slugs = Array.from(
		new Set(
			entries
				.map((e) => e.slug)
				.filter((s) => typeof s === "string" && s.length > 0),
		),
	);
	if (slugs.length === 0) return entries;
	try {
		const rows = await loadRuntimeMeta(slugs, env, ctx);
		const bySlug = new Map<
			string,
			Pick<AggregateTediEntry, "tediId" | "organizationId" | "runtimeKind">
		>();
		const inactiveSlugs = new Set<string>();
		for (const row of rows) {
			if (
				row.runtimeState === "archived" ||
				["error", "paused", "provisioning"].includes(row.status ?? "")
			) {
				inactiveSlugs.add(row.slug);
				continue;
			}
			bySlug.set(row.slug, {
				tediId: row.id,
				organizationId: row.organizationId,
				...(row.runtimeKind === "agent"
					? { runtimeKind: row.runtimeKind }
					: {}),
			});
		}
		return entries
			.filter((entry) => !inactiveSlugs.has(entry.slug))
			.map((entry) => ({ ...entry, ...bySlug.get(entry.slug) }));
	} catch (error) {
		log.warn("Aggregate tedi hydration failed", {
			event: "aggregate.tedi_hydration_failed",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		return entries.map((entry) => ({
			...entry,
			runtimeKind: "agent" as const,
		}));
	}
}
