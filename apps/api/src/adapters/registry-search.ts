import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import type {
	AdapterContext,
	AdapterResult,
	BaseAdapter,
	SearchOptions,
} from "./base";

/**
 * Aggregated search result from multiple adapters
 */
export interface AggregatedResult {
	/** Whether any adapter succeeded */
	success: boolean;
	/** Merged and deduplicated items from all adapters */
	items: LayoutItem[];
	/** Total results across all adapters */
	totalResults: number;
	/** Results per adapter (for debugging/analytics) */
	adapterResults: AdapterResult[];
	/** Errors from failed adapters */
	errors: Array<{ adapter: string; error: string }>;
	/** Total response time in milliseconds */
	responseTimeMs: number;
}

/**
 * Options for registry search methods
 */
export interface RegistrySearchOptions extends SearchOptions {
	/** Only use adapters of specific types */
	adapterTypes?: string[];
	/** Skip specific adapters by ID */
	excludeAdapters?: string[];
	/** Filter to specific adapter IDs */
	includeAdapters?: string[];
	/** Stop after first successful result (for fallback chains) */
	stopOnSuccess?: boolean;
	/** Timeout for entire search operation in ms */
	timeout?: number;
}

/**
 * Select matching adapters in descending priority order.
 */
export function filterAdapters(
	loadedAdapters: Iterable<BaseAdapter>,
	{ adapterTypes, includeAdapters, excludeAdapters }: RegistrySearchOptions,
): BaseAdapter[] {
	let adapters = Array.from(loadedAdapters);

	if (adapterTypes?.length) {
		adapters = adapters.filter((adapter) =>
			adapterTypes.includes(adapter.adapterType),
		);
	}

	if (includeAdapters?.length) {
		adapters = adapters.filter((adapter) =>
			includeAdapters.includes(adapter.id),
		);
	}

	if (excludeAdapters?.length) {
		adapters = adapters.filter(
			(adapter) => !excludeAdapters.includes(adapter.id),
		);
	}

	return adapters.sort(compareAdapterPriority);
}

export function compareAdapterPriority(a: BaseAdapter, b: BaseAdapter): number {
	return b.priority - a.priority;
}

/**
 * Create a context with timeout signal
 */
export function createTimeoutContext(
	ctx: AdapterContext,
	timeout: number,
): { context: AdapterContext; dispose: () => void } {
	const controller = new AbortController();
	const { signal } = ctx;
	const abort = () => controller.abort();
	const timer = setTimeout(abort, timeout);

	if (signal?.aborted) {
		abort();
	} else {
		signal?.addEventListener("abort", abort, { once: true });
	}

	return {
		context: { ...ctx, signal: controller.signal },
		dispose: () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		},
	};
}

/**
 * Aggregate results from multiple adapters
 */
export function aggregateResults(
	results: AdapterResult[],
	startTime: number,
): AggregatedResult {
	const errors: Array<{ adapter: string; error: string }> = [];
	const allItems: LayoutItem[] = [];
	let totalResults = 0;

	for (const result of results) {
		if (result.success) {
			allItems.push(...result.items);
			totalResults += result.totalResults ?? result.items.length;
		} else if (result.error) {
			errors.push({ adapter: result.source, error: result.error });
		}
	}

	// Deduplicate by ID (keep first occurrence, which is from highest priority adapter)
	const seenIds = new Set<string>();
	const deduplicatedItems = allItems.filter((item) => {
		if (seenIds.has(item.id)) {
			return false;
		}
		seenIds.add(item.id);
		return true;
	});

	return {
		success: deduplicatedItems.length > 0 || errors.length === 0,
		items: deduplicatedItems,
		totalResults,
		adapterResults: results,
		errors,
		responseTimeMs: Date.now() - startTime,
	};
}
