import type { AggregateAppEntry } from "./aggregate-types";
import { getApiClient } from "./lib/api-client";
import { StepBudgetExceededError, withStepBudget } from "./lib/step-budget";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "./upstream";
import {
	internalToolCacheKey,
	internalToolInFlight,
	loadInternalTools,
} from "./aggregate-internal-tool-cache";
import type { UpstreamAppWithTools } from "./aggregate-internal-tool-hydration";
import { isAggregateSourceVisited } from "./aggregate-internal-tools";
import { contentFreeMcpException, createMcpLogger } from "./log";
const log = createMcpLogger("mcp.router");

/**
 * Slugs per batched `apps.getBySlugsWithTools` call.
 *
 * A memory bound, not a bound-parameter one (the query chunks its own
 * `inArray`s): hydrating several app surfaces at once in one isolate is what
 * produced the `exceededMemory` kills on `getAppByUniqueSlugWithTools`. See
 * `docs/engineering/mcp/runtime.md`.
 */
const AGGREGATE_PREFETCH_CHUNK = 20;

/**
 * Coalescing window for aggregate prefetches.
 *
 * Nested aggregates can discover their sources at different times. Give nearby
 * arrivals a chance to share an API call.
 */
const AGGREGATE_PREFETCH_COALESCE_MS = 25;

type AggregatePrefetchRequest = {
	slug: string;
	appId?: string;
	hostOrganizationId?: string;
	endpointPrefixes?: string[];
	toolIds?: string[];
	projection?: "contract";
};

type PrefetchItem = {
	request: AggregatePrefetchRequest;
	resolve: (result: UpstreamAppWithTools) => void;
	reject: (error: unknown) => void;
};

type AggregatePrefetchQueue = {
	buffer: PrefetchItem[];
	draining: boolean;
};

const aggregatePrefetchQueues = new WeakMap<object, AggregatePrefetchQueue>();

function timeBatchBody(
	response: Response,
	batchStart: number,
	marks: Record<string, number>,
) {
	if (!response.body) return response;
	const reader = response.body.getReader();
	// Follow the decoder's demand without cloning or buffering the batch.
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(stream) {
				const part = await reader.read();
				if (part.done) {
					marks.bodyEndMs = Date.now() - batchStart;
					stream.close();
				} else {
					marks.firstByteMs ??= Date.now() - batchStart;
					stream.enqueue(part.value);
				}
			},
			cancel: (reason) => reader.cancel(reason),
		},
		{ highWaterMark: 0 },
	);
	return new Response(body, response);
}

async function flushAggregatePrefetch(
	serviceFetch: Fetcher,
	requests: PrefetchItem[],
): Promise<void> {
	const started = Date.now();
	let calls = 0;
	// Report the slowest batch on the existing flush event. Worker lifetime
	// includes background work, so measure delivery at the receiving end.
	let slowest: { batchMs: number } | undefined;
	for (
		let offset = 0;
		offset < requests.length;
		offset += AGGREGATE_PREFETCH_CHUNK
	) {
		const chunk = requests.slice(offset, offset + AGGREGATE_PREFETCH_CHUNK);
		const controller = new AbortController();
		const batchStart = Date.now();
		const marks: Record<string, number> = {
			batchStartMs: batchStart - started,
		};
		try {
			const client = getApiClient({
				serviceFetch: {
					async fetch(request) {
						marks.sendMs = Date.now() - batchStart;
						const response = await serviceFetch.fetch(request);
						marks.headersMs = Date.now() - batchStart;
						return timeBatchBody(response, batchStart, marks);
					},
				},
			});
			const apps = chunk.map((item) => item.request);
			const remaining = UPSTREAM_ATTEMPT_TIMEOUT_MS - (Date.now() - started);
			if (remaining <= 0)
				throw new StepBudgetExceededError(
					"aggregate_prefetch_flush",
					UPSTREAM_ATTEMPT_TIMEOUT_MS,
				);
			calls++;
			const { results } = await withStepBudget(
				"aggregate_prefetch_batch",
				remaining,
				Promise.resolve().then(() =>
					client.apps.getBySlugsWithTools(
						{ apps },
						{ signal: controller.signal },
					),
				),
				undefined,
				"warn",
				{ phase: "upstream_timeout" },
				"strict",
			);
			marks.decodedMs = Date.now() - batchStart;
			let incomplete = 0;
			for (const [index, item] of chunk.entries()) {
				const result = results[index];
				if (result?.slug === item.request.slug) item.resolve(result);
				else {
					incomplete++;
					item.reject(new Error("Incomplete tool definitions batch"));
				}
			}
			if (incomplete > 0)
				log.warn("Aggregate prefetch failed", {
					event: "aggregate.prefetch_failed",
					outcome: "unavailable",
					reason: "incomplete_batch_response",
					appCount: incomplete,
					durationMs: Date.now() - started,
				});
		} catch (error) {
			controller.abort();
			for (const item of chunk) item.reject(error);
			log.warn("Aggregate prefetch failed", {
				event: "aggregate.prefetch_failed",
				outcome: "unavailable",
				reason:
					error instanceof StepBudgetExceededError
						? error.step === "aggregate_prefetch_flush"
							? "batch_not_started_before_deadline"
							: "upstream_timeout"
						: "upstream_request_failed",
				appCount: chunk.length,
				budgetMs: UPSTREAM_ATTEMPT_TIMEOUT_MS,
				durationMs: Date.now() - started,
				error: contentFreeMcpException(error),
			});
		} finally {
			const batchMs = Date.now() - batchStart;
			if (!slowest || batchMs > slowest.batchMs)
				slowest = { ...marks, batchMs };
		}
	}
	console.log(
		JSON.stringify({
			_cm: "aggregate",
			event: "prefetch",
			apps: requests.length,
			calls,
			...slowest,
			ms: Date.now() - started,
		}),
	);
}

async function drainAggregatePrefetch(
	serviceFetch: Fetcher,
	queue: AggregatePrefetchQueue,
): Promise<void> {
	await new Promise<void>((resolve) =>
		setTimeout(resolve, AGGREGATE_PREFETCH_COALESCE_MS),
	);
	// Keep one schema batch in flight per invocation. Arrivals during a flush
	// share the next batch instead of competing for Worker connections.
	while (queue.buffer.length > 0) {
		const requests = queue.buffer;
		queue.buffer = [];
		await flushAggregatePrefetch(serviceFetch, requests);
	}
	queue.draining = false;
}

export async function prefetchAggregateEntries(
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	visited: Set<string>,
	activationEpoch: string,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
	const wanted = new Map<string, AggregatePrefetchRequest>();
	for (const entry of entries) {
		if (isAggregateSourceVisited(visited, entry)) continue;
		const selection = {
			...(entry.projection ? { projection: entry.projection } : {}),
			...(entry.endpointPrefixes?.length
				? { endpointPrefixes: entry.endpointPrefixes }
				: {}),
			...(entry.toolIds?.length ? { toolIds: entry.toolIds } : {}),
		};
		const cacheKey = internalToolCacheKey(entry, selection, activationEpoch);
		if (wanted.has(cacheKey)) continue;
		if (internalToolInFlight.has(cacheKey)) continue;
		wanted.set(cacheKey, {
			slug: entry.slug,
			...(entry.appId ? { appId: entry.appId } : {}),
			...(entry.hostOrganizationId
				? { hostOrganizationId: entry.hostOrganizationId }
				: {}),
			...selection,
		});
	}
	if (wanted.size === 0) return;
	const queue = (ctx && aggregatePrefetchQueues.get(ctx)) ?? {
		buffer: [],
		draining: false,
	};
	if (ctx) aggregatePrefetchQueues.set(ctx, queue);

	await Promise.all(
		[...wanted].map(async ([cacheKey, request]) => {
			const fetchUpstream = () =>
				new Promise<UpstreamAppWithTools>((resolve, reject) => {
					queue.buffer.push({ request, resolve, reject });
					if (!queue.draining) {
						queue.draining = true;
						const job = drainAggregatePrefetch(env.API_SERVICE, queue);
						ctx?.waitUntil(job);
					}
				});
			try {
				await loadInternalTools(cacheKey, request.slug, fetchUpstream, ctx);
			} catch {
				// Prefetch is optional; direct resolution reports a failed cold load.
			}
		}),
	);
}
