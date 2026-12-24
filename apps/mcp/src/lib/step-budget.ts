import {
	reportStepBudgetExceeded,
	StepBudgetExceededError,
	withStepBudget,
} from "./step-budget-deadline";
import { isAbandonedRequestPromise } from "./request-owned-load";

export {
	CACHE_TIER_BUDGET_MS,
	CACHE_WRITE_SLOW_MS,
	MAX_CONCURRENT_CACHE_READS,
	MAX_CONCURRENT_CACHE_WRITES,
	runCacheWrite,
	withCacheReadBudget,
} from "./cache-lane-budget";
export {
	StepBudgetExceededError,
	type StepBudgetPhase,
	type StepBudgetProgress,
	withStepBudget,
} from "./step-budget-deadline";

/**
 * Register a shared in-flight load in its dedupe map with wedge eviction.
 *
 * Every await inside the loads that use this is individually budgeted, so a
 * healthy or merely-slow load always settles well inside `wedgeEvictMs` — the
 * timer is defense-in-depth for the failure mode the budgets cannot prove
 * impossible: a promise that never settles. When it fires, the entry is
 * evicted (next request builds fresh) and the eviction is reported with the
 * same structured diagnosis line. Settlement (either way) clears the timer and
 * evicts normally, so callers must not delete the entry themselves.
 *
 * `startAfter` holds back the wedge timer until that promise settles, for a
 * load that first waits on something else (such as a foreground response). The
 * entry is still shared from the start; only the work after the wait is timed.
 */
export function trackInFlightLoad<K, V>(
	map: Map<K, Promise<V>>,
	key: K,
	load: Promise<V>,
	options: {
		step: string;
		wedgeEvictMs: number;
		resource?: string;
		startAfter?: Promise<unknown>;
	},
): void {
	map.set(key, load);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let settled = false;
	const arm = () => {
		if (settled) return;
		timer = setTimeout(() => {
			if (map.get(key) === load) {
				map.delete(key);
				reportStepBudgetExceeded(
					options.step,
					options.wedgeEvictMs,
					options.resource,
				);
			}
		}, options.wedgeEvictMs);
	};
	if (options.startAfter) options.startAfter.then(arm, arm);
	else arm();
	load
		.catch(() => {})
		.finally(() => {
			settled = true;
			clearTimeout(timer);
			if (map.get(key) === load) {
				map.delete(key);
			}
		});
}

/** Bound the wait and evict only the load that could not be joined.
 */
export async function joinInFlightLoad<K, V>(
	map: Map<K, Promise<V>>,
	key: K,
	load: Promise<V>,
	options: { step: string; budgetMs: number; resource?: string },
): Promise<V> {
	try {
		return await withStepBudget(
			options.step,
			options.budgetMs,
			load,
			options.resource,
		);
	} catch (error) {
		if (
			map.get(key) === load &&
			(error instanceof StepBudgetExceededError ||
				isAbandonedRequestPromise(error))
		) {
			map.delete(key);
		}
		throw error;
	}
}
