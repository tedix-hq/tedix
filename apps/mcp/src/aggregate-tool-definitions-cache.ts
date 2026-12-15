import { hashAggregateCacheKey } from "./lib/cache-key-hash";
import {
	runCacheWrite,
	StepBudgetExceededError,
	withCacheReadBudget,
	withStepBudget,
} from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
const log = createMcpLogger("mcp.router");

// ── Durable per-app tool-definition cache (Workers Cache API) ──
// The snapshot tiers in `aggregate-surface-cache.ts` hold the composed surface,
// but every rebuild of it (one background revalidation per colo roughly every
// two minutes once the 120 s soft window passes, plus every nested graph of a
// consent-composed root) resolved each source app again through apps/api, which
// read every enabled `app_tools` row with its schemas from D1 (~1,270 rows for
// the largest gateway). On 2026-11-04 those reads were the top D1 statement by
// database time while D1 reported "too many resources consumed".
//
// This tier stores one source app's raw `apps.getBySlugsWithTools` entry under
// the same key as the per-isolate `internalToolCache` (activation epoch, source,
// selection), so every isolate in a colo reuses one D1 read. Tool-schema changes
// roll the activation epoch, which is part of the key, so they are never served
// stale. An un-fenced D1 write is seen within the soft TTL, which equals the
// aggregate L2 hard TTL — the staleness bound that already applied per colo.
// Between the soft and hard TTL the entry is served while one refresh runs.
// Fail-open: any Cache API error falls through to the upstream call.
export const TOOL_DEFINITIONS_SOFT_TTL_MS = 600_000;
export const TOOL_DEFINITIONS_HARD_TTL_MS = 3_600_000;
const TOOL_DEFINITIONS_HARD_TTL_SECONDS = TOOL_DEFINITIONS_HARD_TTL_MS / 1000;
const TOOL_DEFINITIONS_CACHED_AT_HEADER = "X-Tedix-Tool-Definitions-Cached-At";

export type ToolDefinitionsRead<T> = { payload: T; stale: boolean };

function toolDefinitionsRequest(cacheKey: string): Request {
	return new Request(
		`https://aggregate-cache.mcp.tedix.internal/v1/tool-definitions/${hashAggregateCacheKey(cacheKey)}`,
	);
}

// Releasing an unread body is best effort and never awaited.
function cancelBody(response: Response): void {
	void Promise.resolve()
		.then(() => response.body?.cancel())
		.catch(() => {});
}

/**
 * Budget for reading and parsing a matched entry's body. The match keeps the
 * cache-tier budget; the body read holds no connection slot and, for a source
 * with over a thousand tools, parses on a CPU the surface rebuild is also
 * using. Giving up on it costs a 12 s upstream read of the same rows.
 */
export const TOOL_DEFINITIONS_BODY_BUDGET_MS = 6_000;

export async function readToolDefinitionsL2<T>(
	cacheKey: string,
	resource?: string,
	onExpired?: () => void,
	ctx?: object,
): Promise<ToolDefinitionsRead<T> | null> {
	// A budget trip stops waiting but cannot cancel the match; a hit that lands
	// afterwards releases its body instead of parsing it.
	let abandoned = false;
	let phase: "match" | "body" | undefined;
	let payloadBytes: number | undefined;
	try {
		if (typeof caches === "undefined" || !caches.default) return null;
		// Only the match is a cache-tier step: a Cache API hang here would sit
		// inside the shared in-flight load.
		const hit = await withCacheReadBudget(
			"tool_definitions_l2_read",
			async () => {
				phase = "match";
				const response = await caches.default.match(
					toolDefinitionsRequest(cacheKey),
				);
				if (response && abandoned) cancelBody(response);
				return response;
			},
			resource,
			undefined,
			ctx,
		).catch((error: unknown) => {
			abandoned = true;
			throw error;
		});
		if (!hit) return null;
		const cachedAt = Number(hit.headers.get(TOOL_DEFINITIONS_CACHED_AT_HEADER));
		const age = Date.now() - cachedAt;
		if (!Number.isFinite(cachedAt) || age >= TOOL_DEFINITIONS_HARD_TTL_MS) {
			onExpired?.();
			cancelBody(hit);
			return null;
		}
		phase = "body";
		const length = hit.headers.get("Content-Length");
		if (length && /^\d+$/.test(length)) payloadBytes = Number(length);
		const body = hit.json() as Promise<T>;
		const payload = await withStepBudget(
			"tool_definitions_l2_body",
			TOOL_DEFINITIONS_BODY_BUDGET_MS,
			body,
			resource,
			"warn",
		).catch((error: unknown) => {
			cancelBody(hit);
			throw error;
		});
		return { payload, stale: age >= TOOL_DEFINITIONS_SOFT_TTL_MS };
	} catch (error) {
		if (error instanceof StepBudgetExceededError) {
			// A lane skip never starts a Cache API operation.
			if (phase)
				log.warn("Tool definitions cache read timed out", {
					event: "aggregate.tool_definitions_read_timeout",
					reason: phase,
					payloadBytes,
					resourceKey: resource,
					outcome: "unavailable",
				});
		} else {
			log.warn("Tool definitions cache read failed", {
				event: "aggregate.tool_definitions_read_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		}
		return null;
	}
}

export async function writeToolDefinitionsL2(
	cacheKey: string,
	payload: unknown,
	resource?: string,
	ctx?: object,
): Promise<void> {
	try {
		if (typeof caches === "undefined" || !caches.default) return;
		const cachedAt = Date.now();
		await runCacheWrite(
			"tool_definitions_l2_write",
			() =>
				caches.default.put(
					toolDefinitionsRequest(cacheKey),
					new Response(JSON.stringify(payload), {
						headers: {
							"Content-Type": "application/json",
							"Cache-Control": `max-age=${TOOL_DEFINITIONS_HARD_TTL_SECONDS}`,
							[TOOL_DEFINITIONS_CACHED_AT_HEADER]: String(cachedAt),
						},
					}),
				),
			{ ctx, resource },
		);
	} catch (error) {
		log.warn("Tool definitions cache write failed", {
			event: "aggregate.tool_definitions_write_failed",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	}
}

export function logToolDefinitionsMiss(
	cacheKey: string,
	reason: "expired" | "invalidated_by_scope" | "never_set" | "fetch_failed",
): void {
	log.info("Tool definitions cache miss", {
		event: "aggregate.tool_definitions_miss",
		resourceKey: hashAggregateCacheKey(cacheKey),
		reason,
	});
}
