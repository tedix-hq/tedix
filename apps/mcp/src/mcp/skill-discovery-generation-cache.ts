import { setBoundedExpiringCacheEntry } from "../lib/bounded-cache";
import {
	CACHE_TIER_BUDGET_MS,
	withCacheReadBudget,
} from "../lib/cache-lane-budget";
import {
	StepBudgetExceededError,
	TIMED_OUT,
	waitWithin,
} from "../lib/step-budget-deadline";
import { createMcpLogger } from "../log";

const log = createMcpLogger("mcp.skill_discovery_cache");
const GENERATION_TTL_MS = 5_000;
// A cold join covers both the read-lane wait and the R2 head. Otherwise a
// queued, healthy read can send every joiner to its own live API fallback.
const GENERATION_COLD_WAIT_MS = 2 * CACHE_TIER_BUDGET_MS;
const GENERATION_STALE_MS = 60_000;
const GENERATION_READ_WEDGE_MS = 15_000;
const MAX_ORGS = 300;

/**
 * Each isolate reuses an org's confirmed generation for five seconds and
 * refreshes it in the background halfway through, so busy isolates do not
 * await the R2 head. While a refresh is pending, callers with waitUntil may
 * use the generation confirmed within the last minute. An R2 read failure
 * drops that confirmation, and a write in this isolate replaces it.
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

export function markerKey(orgId: string): string {
	return `skill-discovery/v1/${encodeURIComponent(orgId)}`;
}

function emptyGeneration(now: number): GenerationState {
	return {
		freshUntil: 0,
		refreshAt: 0,
		expiresAt: now + GENERATION_STALE_MS,
	};
}

export function confirmGeneration(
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
		GENERATION_READ_WEDGE_MS,
	)
		.then(
			({ value, startedAt }) => {
				if (generations.get(orgId) === state)
					confirmGeneration(orgId, value, startedAt, state);
				return value;
			},
			(error: unknown) => {
				if (
					!(error instanceof StepBudgetExceededError) &&
					generations.get(orgId) === state
				)
					generations.delete(orgId);
				throw error;
			},
		)
		.finally(() => {
			if (state.pending === pending) state.pending = undefined;
		});
	state.pending = pending;
	return pending;
}

export async function generationFor(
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
	if (state.value !== undefined) {
		if (ctx) {
			if (now >= state.refreshAt && !state.pending)
				ctx.waitUntil(
					refreshGeneration(env.AGGREGATE_CACHE, orgId, state, ctx).catch(
						(error: unknown) => {
							if (!(error instanceof StepBudgetExceededError))
								logGenerationUnavailable(orgId, error);
						},
					),
				);
			return state.value;
		}
		if (now < state.freshUntil) return state.value;
	}
	const read = refreshGeneration(env.AGGREGATE_CACHE, orgId, state, ctx);
	// Start the caller's clock after a yield so synchronous catalog work
	// before the head does not consume its budget.
	const value = await waitWithin(read, GENERATION_COLD_WAIT_MS, "after_yield");
	if (value !== TIMED_OUT) return value;
	ctx?.waitUntil(read.catch(() => {}));
	throw new StepBudgetExceededError(
		"skill_discovery_generation_read",
		GENERATION_COLD_WAIT_MS,
	);
}

export function logGenerationUnavailable(orgId: string, error: unknown): void {
	// Log the class only: storage errors can echo keys or request details.
	log.warn("Skill discovery generation unavailable", {
		event: "skill_discovery.generation_unavailable",
		organizationId: orgId,
		errorClass: error instanceof Error ? error.constructor.name : typeof error,
		outcome: "unavailable",
	});
}
