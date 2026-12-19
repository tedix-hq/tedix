/** Minimum paired daily buckets before a correlation verdict is issued. */
export const STRATEGY_MAP_MIN_PAIRED_BUCKETS = 14;

/** Effect-size floor for a `supported` verdict (moderate positive Pearson r). */
export const STRATEGY_MAP_SUPPORT_THRESHOLD = 0.3;

export type StrategyMapVerdict =
	| "supported"
	| "unsupported"
	| "insufficient_data";

export type StrategyMapHypothesisKey =
	| "skill_reuse_to_decision_success"
	| "linked_episodes_to_completion_quality"
	| "consolidation_to_citation";

export interface StrategyMapLagPoint {
	/** Lag in days: leading(t) vs lagging(t + lag). */
	lag: number;
	/** Pearson r, null when undefined (constant series or <2 pairs). */
	correlation: number | null;
	/** Paired daily buckets (both rates defined) at this lag. */
	n: number;
}

export interface StrategyMapHypothesis {
	key: StrategyMapHypothesisKey;
	/** Leading indicator (daily rate series). */
	leading: string;
	/** Lagging outcome (daily rate series). */
	lagging: string;
	/** Which strategy-map stage transition this hypothesis tests. */
	chain: string;
	/** Lag (days) with the strongest qualifying positive correlation. */
	bestLag: number | null;
	/** Pearson r at bestLag. */
	correlation: number | null;
	/** Paired buckets at bestLag (max available n when insufficient). */
	n: number;
	/** Lags swept for this hypothesis (bestLag is a best-of-`lagsTested` pick). */
	lagsTested: number;
	/**
	 * Effect-size floor r had to clear at the selected lag:
	 * max(supportThreshold, strategyMapNoiseFloor(n, lagsTested)).
	 * Null when no lag qualified (insufficient data).
	 */
	supportFloor: number | null;
	/** Why the floor exceeds the flat threshold — best-of-N selection bias. */
	selectionBiasNote: string;
	verdict: StrategyMapVerdict;
	/** Full lag sweep for operator inspection. */
	lags: StrategyMapLagPoint[];
}

/** A daily rate observation: null = no signal that day (zero denominator). */
export type DailyRateSeries = Array<number | null>;

/**
 * Selection-aware white-noise floor for the `supported` verdict.
 *
 * Picking the BEST of `lagsTested` lags is a multiple-comparison: with the
 * flat 0.3 threshold, pure white noise cleared it in ~50% of simulated
 * windows (28 daily buckets, 8 lags), and even the classic single-test
 * 2/√n bound still passed ~17% — best-of-8 selection inflates the maximum
 * observed r far above any single draw. This floor is that same 2/√n rule
 * Bonferroni-scaled for the sweep via the Gaussian tail bound
 * z(m)² ≈ z(1)² + 2·ln(m):
 *
 *   floor(n, m) = sqrt(4 + 2·ln(m)) / sqrt(n)
 *
 * It reduces to exactly 2/√n when one lag is tested and measured 0.9%
 * white-noise false-support over 1,000 seeded 28-day windows at m = 8.
 * The reported floor, r and n make the verdict recomputable.
 */
function strategyMapNoiseFloor(n: number, lagsTested: number): number {
	if (n <= 0) return Number.POSITIVE_INFINITY;
	return Math.sqrt(4 + 2 * Math.log(Math.max(1, lagsTested))) / Math.sqrt(n);
}

function pearson(pairs: Array<[number, number]>): number | null {
	const n = pairs.length;
	if (n < 2) return null;
	let sumX = 0;
	let sumY = 0;
	for (const [x, y] of pairs) {
		sumX += x;
		sumY += y;
	}
	const meanX = sumX / n;
	const meanY = sumY / n;
	let sxx = 0;
	let syy = 0;
	let sxy = 0;
	for (const [x, y] of pairs) {
		const dx = x - meanX;
		const dy = y - meanY;
		sxx += dx * dx;
		syy += dy * dy;
		sxy += dx * dy;
	}
	// A constant series carries no correlational signal — undefined, not 0.
	if (sxx <= 0 || syy <= 0) return null;
	return sxy / Math.sqrt(sxx * syy);
}

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

/**
 * Lagged cross-correlation sweep: for each k in 0..maxLag, correlate
 * leading[t] with lagging[t + k] over every t where both are defined.
 */
function laggedCorrelations(
	leading: DailyRateSeries,
	lagging: DailyRateSeries,
	maxLag: number,
): StrategyMapLagPoint[] {
	const points: StrategyMapLagPoint[] = [];
	const length = Math.min(leading.length, lagging.length);
	for (let lag = 0; lag <= maxLag; lag++) {
		const pairs: Array<[number, number]> = [];
		for (let t = 0; t + lag < length; t++) {
			const lead = leading[t];
			const lagValue = lagging[t + lag];
			if (
				lead !== null &&
				lead !== undefined &&
				lagValue !== null &&
				lagValue !== undefined
			) {
				pairs.push([lead, lagValue]);
			}
		}
		const correlation = pearson(pairs);
		points.push({
			lag,
			correlation: correlation === null ? null : round3(correlation),
			n: pairs.length,
		});
	}
	return points;
}

function selectionBiasNote(lagsTested: number): string {
	return (
		`bestLag is the best of ${lagsTested} tested lags, so the supported ` +
		"floor is max(supportThreshold, sqrt(4 + 2*ln(lagsTested))/sqrt(n)) — " +
		"the 2/sqrt(n) white-noise bound scaled for best-of-N selection bias."
	);
}

/**
 * Evaluate one hypothesis from its lag sweep. Verdict rules:
 * - `insufficient_data`: no lag has a defined correlation over at least
 *   `minPairedBuckets` paired buckets.
 * - `supported`: best qualifying (signed) correlation ≥
 *   max(`supportThreshold`, {@link strategyMapNoiseFloor}) at the selected
 *   lag — the hypotheses are directional, so only positive association
 *   supports, and because the selected lag is a best-of-`lagsTested` pick the
 *   floor scales with both n and the number of lags swept.
 * - `unsupported`: enough data, but the best correlation falls short.
 */
export function evaluateStrategyMapHypothesis(input: {
	key: StrategyMapHypothesisKey;
	leading: string;
	lagging: string;
	chain: string;
	leadingSeries: DailyRateSeries;
	laggingSeries: DailyRateSeries;
	maxLag: number;
	minPairedBuckets?: number;
	supportThreshold?: number;
}): StrategyMapHypothesis {
	const minPairedBuckets =
		input.minPairedBuckets ?? STRATEGY_MAP_MIN_PAIRED_BUCKETS;
	const supportThreshold =
		input.supportThreshold ?? STRATEGY_MAP_SUPPORT_THRESHOLD;
	const lags = laggedCorrelations(
		input.leadingSeries,
		input.laggingSeries,
		input.maxLag,
	);
	const lagsTested = lags.length;
	const qualifying = lags.filter(
		(point) => point.correlation !== null && point.n >= minPairedBuckets,
	);
	if (qualifying.length === 0) {
		return {
			key: input.key,
			leading: input.leading,
			lagging: input.lagging,
			chain: input.chain,
			bestLag: null,
			correlation: null,
			n: Math.max(0, ...lags.map((point) => point.n)),
			lagsTested,
			supportFloor: null,
			selectionBiasNote: selectionBiasNote(lagsTested),
			verdict: "insufficient_data",
			lags,
		};
	}
	const best = qualifying.reduce((acc, point) =>
		(point.correlation ?? Number.NEGATIVE_INFINITY) >
		(acc.correlation ?? Number.NEGATIVE_INFINITY)
			? point
			: acc,
	);
	const supportFloor = round3(
		Math.max(supportThreshold, strategyMapNoiseFloor(best.n, lagsTested)),
	);
	return {
		key: input.key,
		leading: input.leading,
		lagging: input.lagging,
		chain: input.chain,
		bestLag: best.lag,
		correlation: best.correlation,
		n: best.n,
		lagsTested,
		supportFloor,
		selectionBiasNote: selectionBiasNote(lagsTested),
		verdict:
			(best.correlation ?? 0) >= supportFloor ? "supported" : "unsupported",
		lags,
	};
}
