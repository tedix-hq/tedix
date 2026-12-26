import { foregroundResponseReady } from "./foreground-response";
import {
	toInternalResolveResult,
	type UpstreamAppWithTools,
} from "./aggregate-internal-tool-hydration";
import {
	logToolDefinitionsMiss,
	readToolDefinitionsL2,
	writeToolDefinitionsL2,
} from "./aggregate-tool-definitions-cache";
import type {
	AggregateSourceRef,
	InternalResolveResult,
	InternalToolSelection,
} from "./aggregate-types";
import {
	StepBudgetExceededError,
	trackInFlightLoad,
	withStepBudget,
} from "./lib/step-budget";
import {
	PRE_TOOL_COLD_CATALOG_DEADLINE_MS,
	requestPhaseTimings,
} from "./mcp/phase-timings";

type WriteRelease = "evict" | "discard";

interface SourceEntry {
	result: InternalResolveResult;
	expiresAt: number;
	invalidated?: boolean;
	releaseWrite?: (reason: WriteRelease) => void;
}

export const internalToolCache = new Map<string, SourceEntry>();
export const internalToolInFlight = new Map<
	string,
	Promise<InternalResolveResult>
>();
const toolDefinitionsReady = new WeakMap<
	Promise<InternalResolveResult>,
	Promise<InternalResolveResult>
>();
const MAX_INTERNAL_TOOL_CACHE_ENTRIES = 64;
const MAX_INTERNAL_TOOL_CACHE_ROWS = 4_000;
const INTERNAL_TOOL_CACHE_TTL_MS = 120_000;
/**
 * Evict a wedged load so later requests can retry. The 30s limit exceeds the
 * sum of the inner budgets: an 11s durable read plus a 12s upstream call.
 * See `docs/engineering/mcp/runtime.md`.
 */
const INTERNAL_TOOL_WEDGE_EVICT_MS = 30_000;

/**
 * Identity of an aggregate source in the per-source cache.
 * An id-linked entry is keyed by id and host organization, never by its
 * stored (possibly stale) slug, so it cannot reuse a slug-keyed result.
 */
function aggregateSourceKey(ref: AggregateSourceRef): string {
	return ref.appId
		? `id:${ref.appId}@${ref.hostOrganizationId ?? ""}`
		: ref.hostOrganizationId
			? `slug:${ref.slug}@${ref.hostOrganizationId}`
			: ref.slug;
}

export function internalToolCacheKey(
	source: AggregateSourceRef,
	selection?: InternalToolSelection,
	activationEpoch = "direct",
): string {
	const normalized = {
		...(selection?.endpointPrefixes?.length
			? { endpointPrefixes: selection.endpointPrefixes }
			: {}),
		...(selection?.toolIds?.length ? { toolIds: selection.toolIds } : {}),
		...(selection?.projection ? { projection: selection.projection } : {}),
	};
	return `internal:${activationEpoch}:${aggregateSourceKey(source)}:${JSON.stringify(normalized)}`;
}

/** Seed the per-isolate L1 entry for a resolved source app. */
function rememberInternalTools(
	cacheKey: string,
	result: InternalResolveResult,
): void {
	// Index rebuilds visit organizations sequentially; retaining their source
	// schemas must not accumulate the entire selection behind the index.
	internalToolCache.get(cacheKey)?.releaseWrite?.("discard");
	internalToolCache.delete(cacheKey);
	if (result.tools.length > MAX_INTERNAL_TOOL_CACHE_ROWS) return;
	let rows = result.tools.length;
	for (const cached of internalToolCache.values())
		rows += cached.result.tools.length;
	for (const [key, cached] of internalToolCache) {
		if (
			rows <= MAX_INTERNAL_TOOL_CACHE_ROWS &&
			internalToolCache.size < MAX_INTERNAL_TOOL_CACHE_ENTRIES
		)
			break;
		// Capacity eviction must still warm the durable cache.
		cached.releaseWrite?.("evict");
		internalToolCache.delete(key);
		rows -= cached.result.tools.length;
	}
	internalToolCache.set(cacheKey, {
		result,
		expiresAt: Date.now() + INTERNAL_TOOL_CACHE_TTL_MS,
	});
}

/** Release the writer in its owning request. The response promise only
 * retains the race's resolver after eviction, never the source schemas. */
async function persistSource(
	cacheKey: string,
	slug: string,
	payload: UpstreamAppWithTools,
	ctx?: Pick<ExecutionContext, "waitUntil">,
) {
	const readAt = Date.now();
	const entry = internalToolCache.get(cacheKey);
	const response = ctx && foregroundResponseReady(ctx);
	if (entry && response) {
		const release = Promise.withResolvers<WriteRelease>();
		entry.releaseWrite = release.resolve;
		const reason = await Promise.race([response, release.promise]);
		delete entry.releaseWrite;
		if (
			reason === "discard" ||
			entry.invalidated ||
			entry.expiresAt <= Date.now() ||
			(reason !== "evict" && internalToolCache.get(cacheKey) !== entry)
		)
			return;
	}
	return writeToolDefinitionsL2(cacheKey, payload, slug, ctx, readAt);
}

/** Scope changes refresh definitions without discarding the fallback. */
export function invalidateToolDefinitionsByScope(): void {
	for (const entry of internalToolCache.values()) {
		entry.expiresAt = 0;
		entry.invalidated = true;
		entry.releaseWrite?.("discard");
	}
}

/** Shared by prefetch and direct resolution, including the entire refresh. */
export async function loadInternalTools(
	cacheKey: string,
	upstreamSlug: string,
	fetchUpstream: () => Promise<UpstreamAppWithTools>,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<InternalResolveResult> {
	let cached = internalToolCache.get(cacheKey);
	if (cached && cached.expiresAt > Date.now()) return cached.result;
	// Nothing to serve while it loads: a call waiting here may exceed the
	// ordinary pre-tool deadline, as a purge or deploy leaves every key cold.
	if (!cached && ctx)
		requestPhaseTimings(ctx).extendDeadline(PRE_TOOL_COLD_CATALOG_DEADLINE_MS);
	const existing = internalToolInFlight.get(cacheKey);
	if (existing) {
		if (cached) return cached.result;
		try {
			return await waitForInternalTools(cacheKey, upstreamSlug, existing);
		} catch (error) {
			if (
				error instanceof StepBudgetExceededError &&
				error.step === "internal_tool_join"
			)
				throw error;
			// The shared prefetch may have failed, or workerd may have rejected
			// this join after its owner ended. The wait evicts that exact load.
			// Let concurrent joiners reuse a single replacement.
			cached = internalToolCache.get(cacheKey);
			if (cached && cached.expiresAt > Date.now()) return cached.result;
			const replacement = internalToolInFlight.get(cacheKey);
			if (replacement)
				return waitForInternalTools(cacheKey, upstreamSlug, replacement);
		}
	}
	let serveStale: ((result: InternalResolveResult) => void) | undefined;
	const staleReady = new Promise<InternalResolveResult>((resolve) => {
		serveStale = resolve;
	});
	const pending = (async () => {
		let stale = cached?.result;
		let expired = !!cached;
		try {
			const durable = cached?.invalidated
				? null
				: await readToolDefinitionsL2<UpstreamAppWithTools>(
						cacheKey,
						upstreamSlug,
						() => {
							expired = true;
						},
						ctx,
					);
			if (durable?.payload.app) {
				stale = toInternalResolveResult(upstreamSlug, durable.payload);
				rememberInternalTools(cacheKey, stale);
				if (!durable.stale) return stale;
				serveStale?.(stale);
			}
			logToolDefinitionsMiss(
				cacheKey,
				cached?.invalidated
					? "invalidated_by_scope"
					: expired || durable
						? "expired"
						: "never_set",
			);
			const result = await fetchUpstream();
			const resolved = toInternalResolveResult(upstreamSlug, result);
			rememberInternalTools(cacheKey, resolved);
			if (result.app) {
				const write = persistSource(cacheKey, upstreamSlug, result, ctx);
				ctx?.waitUntil(write);
			}
			return resolved;
		} catch (error) {
			logToolDefinitionsMiss(cacheKey, "fetch_failed");
			if (!stale) throw error;
			// Keep the fallback through refusals; the ordinary L1 TTL spaces retries.
			rememberInternalTools(cacheKey, stale);
			return stale;
		}
	})();
	toolDefinitionsReady.set(pending, Promise.race([pending, staleReady]));
	trackInFlightLoad(internalToolInFlight, cacheKey, pending, {
		step: "internal_tool_in_flight",
		wedgeEvictMs: INTERNAL_TOOL_WEDGE_EVICT_MS,
		resource: upstreamSlug,
	});
	ctx?.waitUntil(pending.catch(() => {}));
	if (cached) return cached.result;
	return waitForInternalTools(cacheKey, upstreamSlug, pending);
}

async function waitForInternalTools(
	cacheKey: string,
	upstreamSlug: string,
	pending: Promise<InternalResolveResult>,
): Promise<InternalResolveResult> {
	try {
		return await withStepBudget(
			"internal_tool_join",
			INTERNAL_TOOL_WEDGE_EVICT_MS,
			toolDefinitionsReady.get(pending) ?? pending,
			upstreamSlug,
		);
	} catch (error) {
		if (internalToolInFlight.get(cacheKey) === pending)
			internalToolInFlight.delete(cacheKey);
		throw error;
	}
}
