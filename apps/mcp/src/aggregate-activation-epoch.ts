import {
	CACHE_TIER_BUDGET_MS,
	StepBudgetExceededError,
	withStepBudget,
} from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
const log = createMcpLogger("mcp.router");

const AGGREGATE_ACTIVATION_MARKER_KEY = "aggregate-activation/v1/current";
const AGGREGATE_ACTIVATION_EPOCH_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
function isValidAggregateActivationEpoch(value: string): boolean {
	const match = value.match(AGGREGATE_ACTIVATION_EPOCH_PATTERN);
	return Boolean(match && match[0] === value);
}

type ActivationEpoch = { value: string; cacheable: boolean };
type MarkerRead = ActivationEpoch & { stale?: true };

/**
 * Isolates reuse a confirmed marker for five seconds from the start of its
 * read and refresh it in the background halfway through. Every discovery
 * request used to await its own R2 read; a slow one cost the request 2.5 s.
 *
 * When a refresh is slow or fails, callers continue with the isolate's last
 * confirmed marker if it was read within the last minute, and the next request
 * retries. A purge in this isolate discards that marker; other isolates follow
 * within the TTL, or within the stale window while the marker store is slow.
 * Without a recent marker a failed or slow read still fails closed.
 */
const AGGREGATE_ACTIVATION_EPOCH_TTL_MS = 5_000;
const AGGREGATE_ACTIVATION_EPOCH_STALE_MS = 60_000;
interface ActivationEpochState {
	value?: string;
	confirmedAt: number;
	expiresAt: number;
	refreshAt: number;
	generation: number;
	pending?: Promise<ActivationEpoch>;
}
const activationEpochStates = new WeakMap<object, ActivationEpochState>();

function activationEpochState(env: CloudflareEnv): ActivationEpochState | null {
	const binding =
		("AGGREGATE_CACHE" in env && env.AGGREGATE_CACHE) || env.AGGREGATE_EPOCH_KV;
	if (!binding) return null;
	let state = activationEpochStates.get(binding);
	if (!state) {
		state = { confirmedAt: 0, expiresAt: 0, refreshAt: 0, generation: 0 };
		activationEpochStates.set(binding, state);
	}
	return state;
}

function loadActivationEpoch(
	env: CloudflareEnv,
	state: ActivationEpochState,
): Promise<ActivationEpoch> {
	if (state.pending) return state.pending;
	const startedAt = Date.now();
	const generation = state.generation;
	const fallback =
		state.value !== undefined &&
		startedAt - state.confirmedAt < AGGREGATE_ACTIVATION_EPOCH_STALE_MS
			? state.value
			: undefined;
	const pending = readAggregateActivationEpochUncached(env, fallback)
		.then(({ value, cacheable, stale }) => {
			if (cacheable && !stale && state.generation === generation) {
				state.value = value;
				state.confirmedAt = startedAt;
				state.expiresAt = startedAt + AGGREGATE_ACTIVATION_EPOCH_TTL_MS;
				state.refreshAt = startedAt + AGGREGATE_ACTIVATION_EPOCH_TTL_MS / 2;
			}
			return { value, cacheable };
		})
		.finally(() => {
			if (state.pending === pending) state.pending = undefined;
		});
	state.pending = pending;
	return pending;
}

export async function readAggregateActivationEpoch(
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<ActivationEpoch> {
	const state = activationEpochState(env);
	if (!state) return readAggregateActivationEpochUncached(env);
	const now = Date.now();
	if (state.value !== undefined && now < state.expiresAt) {
		if (ctx && now >= state.refreshAt && !state.pending) {
			ctx.waitUntil(loadActivationEpoch(env, state).catch(() => {}));
		}
		return { value: state.value, cacheable: true };
	}
	const result = await loadActivationEpoch(env, state);
	// Callers that joined a failed read must not share its fallback generation.
	return result.cacheable
		? result
		: { value: `unavailable:${crypto.randomUUID()}`, cacheable: false };
}

const MARKER_READ_SLOW = Symbol("marker-read-slow");

function serveLastConfirmedEpoch(
	value: string,
	reason: "slow" | "failed",
): MarkerRead {
	log.warn("Aggregate activation epoch read served the last confirmed marker", {
		event: "aggregate.activation_epoch_stale_served",
		step: "aggregate_activation_epoch_read",
		reason,
		budgetMs: CACHE_TIER_BUDGET_MS,
		outcome: "ok",
	});
	return { value, cacheable: true, stale: true };
}

/**
 * With a recent confirmed marker to fall back on, a slow read is not a failed
 * request, so it bypasses the `step_budget.exceeded` unavailable report.
 */
async function getMarkerObject(
	bucket: R2Bucket,
	fallback: string | undefined,
): Promise<R2ObjectBody | null | typeof MARKER_READ_SLOW> {
	const read = bucket.get(AGGREGATE_ACTIVATION_MARKER_KEY);
	if (fallback === undefined) {
		return withStepBudget(
			"aggregate_activation_epoch_read",
			CACHE_TIER_BUDGET_MS,
			read,
			AGGREGATE_ACTIVATION_MARKER_KEY,
		);
	}
	read.catch(() => {});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const slow = new Promise<typeof MARKER_READ_SLOW>((resolve) => {
		timer = setTimeout(() => resolve(MARKER_READ_SLOW), CACHE_TIER_BUDGET_MS);
	});
	try {
		return await Promise.race([read, slow]);
	} finally {
		clearTimeout(timer);
	}
}

async function readAggregateActivationEpochUncached(
	env: CloudflareEnv,
	fallback?: string,
): Promise<MarkerRead> {
	if (env.AGGREGATE_EPOCH_KV) {
		try {
			const value = await withStepBudget(
				"aggregate_activation_epoch_instant_read",
				CACHE_TIER_BUDGET_MS,
				env.AGGREGATE_EPOCH_KV.get(AGGREGATE_ACTIVATION_MARKER_KEY),
				AGGREGATE_ACTIVATION_MARKER_KEY,
			);
			if (value !== null) {
				if (isValidAggregateActivationEpoch(value)) {
					return { value, cacheable: true };
				}
				console.warn(
					"[aggregate] KV Instant activation epoch marker is invalid",
				);
			}
		} catch (error) {
			if (!(error instanceof StepBudgetExceededError)) {
				log.warn("KV Instant aggregate activation epoch read failed", {
					event: "aggregate.activation_epoch_instant_read_failed",
					outcome: "unavailable",
					error: contentFreeMcpException(error),
				});
			}
		}
	}
	if (!("AGGREGATE_CACHE" in env) || !env.AGGREGATE_CACHE) {
		return { value: "local", cacheable: true };
	}
	try {
		const object = await getMarkerObject(env.AGGREGATE_CACHE, fallback);
		if (object === MARKER_READ_SLOW) {
			return serveLastConfirmedEpoch(fallback as string, "slow");
		}
		if (!object) return { value: "initial", cacheable: true };
		if (typeof object.size === "number" && object.size > 128) {
			console.warn("[aggregate] activation epoch marker is invalid");
			return { value: `unavailable:${crypto.randomUUID()}`, cacheable: false };
		}
		const value = await object.text();
		if (!isValidAggregateActivationEpoch(value)) {
			console.warn("[aggregate] activation epoch marker is invalid");
			return { value: `unavailable:${crypto.randomUUID()}`, cacheable: false };
		}
		return { value, cacheable: true };
	} catch (error) {
		if (!(error instanceof StepBudgetExceededError)) {
			log.warn("Aggregate activation epoch read failed", {
				event: "aggregate.activation_epoch_read_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		}
		if (fallback !== undefined)
			return serveLastConfirmedEpoch(fallback, "failed");
		// Without a recent confirmed marker, never reuse an earlier generation. A
		// unique generation also prevents this request from joining or seeding any
		// shared aggregate/internal cache while R2 is unavailable.
		return { value: `unavailable:${crypto.randomUUID()}`, cacheable: false };
	}
}

export async function writeAggregateActivationEpoch(
	env: CloudflareEnv,
	activationEpoch: string,
): Promise<void> {
	try {
		await writeAggregateActivationMarkers(env, activationEpoch);
	} finally {
		// Discard this isolate's marker and any read that started before the
		// write, so the next reader here reads the new generation. Other isolates
		// follow within the TTL.
		const state = activationEpochState(env);
		if (state) {
			state.generation += 1;
			state.value = undefined;
			state.pending = undefined;
		}
	}
}

async function writeAggregateActivationMarkers(
	env: CloudflareEnv,
	activationEpoch: string,
): Promise<void> {
	// Keep the existing R2 fence current first. If the optional fast-path write
	// fails, removing its old pointer makes readers fall through to this marker.
	if ("AGGREGATE_CACHE" in env && env.AGGREGATE_CACHE) {
		await env.AGGREGATE_CACHE.put(
			AGGREGATE_ACTIVATION_MARKER_KEY,
			activationEpoch,
		);
	}
	if (!env.AGGREGATE_EPOCH_KV) return;
	try {
		await withStepBudget(
			"aggregate_activation_epoch_instant_write",
			CACHE_TIER_BUDGET_MS,
			env.AGGREGATE_EPOCH_KV.put(
				AGGREGATE_ACTIVATION_MARKER_KEY,
				activationEpoch,
			),
			AGGREGATE_ACTIVATION_MARKER_KEY,
		);
	} catch (error) {
		// A stale-but-valid Instant pointer would mask the fresh R2 fallback. Remove
		// it before allowing the purge to continue; if deletion also fails, abort
		// the purge so no caller is told that the new generation is active.
		await withStepBudget(
			"aggregate_activation_epoch_instant_delete",
			CACHE_TIER_BUDGET_MS,
			env.AGGREGATE_EPOCH_KV.delete(AGGREGATE_ACTIVATION_MARKER_KEY),
			AGGREGATE_ACTIVATION_MARKER_KEY,
		);
		if (!(error instanceof StepBudgetExceededError)) {
			log.warn("KV Instant aggregate activation epoch write failed", {
				event: "aggregate.activation_epoch_instant_write_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		}
	}
}
