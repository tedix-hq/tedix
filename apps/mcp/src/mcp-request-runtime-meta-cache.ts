import { getApiClient } from "./lib/api-client";
import { setBoundedExpiringCacheEntry } from "./lib/bounded-cache";
import { hashAggregateCacheKey } from "./lib/cache-key-hash";
import { joinOrStartLoad } from "./lib/request-owned-load";
import {
	runCacheWrite,
	withCacheReadBudget,
	withStepBudget,
} from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "./upstream";

const log = createMcpLogger("mcp.router");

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
	return joinOrStartLoad(runtimeMetaInFlight, key, () =>
		fetchAndCacheRuntimeMeta(key, slugs, env, ctx, step),
	);
}

function fetchAndCacheRuntimeMeta(
	key: string,
	slugs: string[],
	env: CloudflareEnv,
	ctx: ExecutionContext | undefined,
	step: string,
): Promise<RuntimeMetaRow[]> {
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

export async function loadRuntimeMeta(
	slugs: string[],
	env: CloudflareEnv,
	ctx?: ExecutionContext,
): Promise<RuntimeMetaRow[]> {
	const key = [...slugs].sort().join("\n");
	const cached = runtimeMetaCache.get(key);
	if (cached && cached.expiresAt > Date.now()) {
		return serveRuntimeMeta(key, cached, slugs, env, ctx);
	}
	if (!runtimeMetaInFlight.has(key)) {
		const shared = await readSharedRuntimeMeta(key, ctx);
		if (shared) {
			rememberRuntimeMeta(key, shared.rows, shared.cachedAt);
			return serveRuntimeMeta(key, shared, slugs, env, ctx);
		}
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
