import { ADAPTIVE_SUCCESS_MARGIN } from "./routing-mode";

/** A boost alone should not push the uncalibrated leader out of the comparable pool. */
export const MAX_POSITIVE_CALIBRATION_OFFSET = ADAPTIVE_SUCCESS_MARGIN;

/** Weight of the prior, in equivalent route results. */
export const MIN_ROUTE_RESULTS = 5;

/** A calibration offset never moves an estimate past these bounds. */
const CALIBRATED_SUCCESS_FLOOR = 0.05;
const CALIBRATED_SUCCESS_CEILING = 0.95;

/**
 * Shift an estimated success by a calibration offset. The shift stops at the
 * floor or ceiling, and never moves an estimate already beyond one further out.
 */
export function calibrateEstimate(estimate: number, offset: number) {
	if (!offset) return estimate;
	const shifted = estimate + offset;
	return offset > 0
		? Math.min(shifted, Math.max(estimate, CALIBRATED_SUCCESS_CEILING))
		: Math.max(shifted, Math.min(estimate, CALIBRATED_SUCCESS_FLOOR));
}

type WeightedResults = {
	weightedAttempts: number;
	weightedSuccesses: number;
};

/** Shift the posterior mean without changing its weight of evidence. */
export function successPosterior(
	prior: WeightedResults,
	{ weightedAttempts, weightedSuccesses }: WeightedResults,
	offset: number,
) {
	const mean = (prior.weightedSuccesses + 1) / (prior.weightedAttempts + 2);
	let alpha = MIN_ROUTE_RESULTS * mean + weightedSuccesses;
	let beta =
		MIN_ROUTE_RESULTS * (1 - mean) + (weightedAttempts - weightedSuccesses);
	const estimate = alpha / (alpha + beta);
	const expectedSuccess = calibrateEstimate(estimate, offset);
	if (expectedSuccess !== estimate) {
		const weight = alpha + beta;
		alpha = expectedSuccess * weight;
		beta = (1 - expectedSuccess) * weight;
	}
	return { alpha, beta, estimate, expectedSuccess };
}

/** FNV-1a seed and Mulberry32. Keep draws off both endpoints for log and power. */
export function randomStream(seed: string) {
	let state = 0x811c9dc5;
	for (let i = 0; i < seed.length; i++)
		state = Math.imul(state ^ seed.charCodeAt(i), 0x01000193);
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), state | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return (((t ^ (t >>> 14)) >>> 0) + 0.5) / 2 ** 32;
	};
}

/** Marsaglia and Tsang's gamma sampler, including fractional prior counts below one. */
function gamma(shape: number, random: () => number): number {
	if (shape < 1) return gamma(shape + 1, random) * random() ** (1 / shape);
	const d = shape - 1 / 3;
	const c = 1 / Math.sqrt(9 * d);
	for (;;) {
		const x =
			Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random());
		const v = (1 + c * x) ** 3;
		if (v > 0 && Math.log(random()) < (x * x) / 2 + d * (1 - v + Math.log(v)))
			return d * v;
	}
}

export function samplePosterior(
	alpha: number,
	beta: number,
	random: () => number,
) {
	const a = gamma(alpha, random);
	return a / (a + gamma(beta, random));
}
