import { routeLabel } from "./routing-allowance";
import {
	calibrateEstimate,
	MAX_POSITIVE_CALIBRATION_OFFSET,
} from "./routing-estimate";
import type { RoutingScore } from "./routing-score-types";

/** A route and kind of Work whose calibrated estimate misses by this much or more is a gap. */
export const CALIBRATION_GAP_THRESHOLD = 0.1;

/** Keep the existing bound for downward corrections. */
const MIN_CALIBRATION_OFFSET = -0.9;

/** Smaller changes to an offset are not recorded. */
const MIN_OFFSET_CHANGE = 0.01;

/** Picks made under a correction before the correction itself can be judged. */
const ROLLBACK_MIN_SAMPLES = 8;

/**
 * A correction is rolled back when the picks made under it landed this much
 * further from their outcomes than the uncorrected estimates would have.
 */
const ROLLBACK_WORSE_BY = 0.1;

/** After a rollback the route and kind of Work stay uncorrected this long. */
export const ROLLBACK_HOLD_DAYS = 7;

const DAY_MS = 86_400_000;

export interface CalibrationPick {
	decisionId: string;
	organizationId: string;
	/** Recorded `expectedSuccess` of the route the pick chose, after any calibration. */
	expectedSuccess: number;
	/** The route's estimate before calibration. */
	estimate: number;
	/** The calibration offset the pick applied; 0 when none. */
	offset: number;
	route: string;
}

/** The settled Attempt that a pick's decision produced, with its outcome rules applied. */
export interface CalibrationAttempt {
	decisionId: string;
	organizationId: string;
	workKind: string;
	outcome: string | null;
	reworkedAt: string | null;
	/**
	 * Who a failure belongs to; only a model failure counts. Null for an
	 * Attempt that did not fail. Route scoring reads the same attribution.
	 */
	failureAttribution:
		| "model"
		| "dispatch"
		| "infrastructure"
		| "unknown"
		| null;
}

export interface CalibrationRow {
	organizationId: string;
	route: string;
	workKind: string;
	sampleCount: number;
	/** Mean recorded prediction, after any calibration the picks applied. */
	meanPrediction: number;
	/** Mean estimate before calibration. */
	meanEstimate: number;
	actualRate: number;
	/** actualRate - meanPrediction, as a fraction (0.2 is 20 points). */
	difference: number;
	/** Each pick's estimate before calibration. */
	estimates: number[];
	/** Picks that applied a nonzero correction. */
	corrected: {
		sampleCount: number;
		successes: number;
		predictionSum: number;
		estimateSum: number;
	};
}

/**
 * True for a success, false for a failure, null when the Attempt does not
 * count at all (cancelled, expired, unsettled, or a failure outside the
 * model's control or of unknown cause).
 */
export function calibrationSuccess(
	attempt: Pick<
		CalibrationAttempt,
		"outcome" | "reworkedAt" | "failureAttribution"
	>,
): boolean | null {
	if (!attempt.outcome) return null;
	if (attempt.outcome === "cancelled" || attempt.outcome === "expired")
		return null;
	if (
		(attempt.outcome === "failed" || attempt.outcome === "rejected") &&
		attempt.failureAttribution !== "model"
	)
		return null;
	return (
		(attempt.outcome === "succeeded" ||
			attempt.outcome === "landed_unverified") &&
		!attempt.reworkedAt
	);
}

/** The fields of a scored route that a pick's prediction reads. */
export interface PredictionChoice {
	key: string;
	tool: string;
	model: string | null;
	effort: string | null;
	expectedSuccess?: number | null;
	uncalibratedSuccess?: number | null;
	calibrationOffset?: number | null;
}

/** The pick's recorded prediction for the route it chose, or null when none was recorded. */
export function pickPrediction(
	detail:
		| (Pick<RoutingScore, "chosen"> & { choices: readonly PredictionChoice[] })
		| null
		| undefined,
) {
	if (!detail?.chosen) return null;
	const choice = detail.choices.find((row) => row.key === detail.chosen);
	if (typeof choice?.expectedSuccess !== "number") return null;
	return {
		expectedSuccess: choice.expectedSuccess,
		estimate: choice.uncalibratedSuccess ?? choice.expectedSuccess,
		offset: choice.calibrationOffset ?? 0,
		route: routeLabel(choice),
	};
}

/**
 * Match each pick to its settled Attempt and group by organization, route and
 * kind of Work. A pick with no settled, counted Attempt is skipped.
 */
export function buildCalibrationRows(
	picks: readonly CalibrationPick[],
	attempts: readonly CalibrationAttempt[],
): CalibrationRow[] {
	const attemptByDecision = new Map<string, CalibrationAttempt>();
	for (const attempt of attempts) {
		if (calibrationSuccess(attempt) === null) continue;
		if (!attemptByDecision.has(attempt.decisionId))
			attemptByDecision.set(attempt.decisionId, attempt);
	}
	const groups = new Map<
		string,
		{
			organizationId: string;
			route: string;
			workKind: string;
			sampleCount: number;
			predictionSum: number;
			estimateSum: number;
			successes: number;
			estimates: number[];
			corrected: CalibrationRow["corrected"];
		}
	>();
	for (const pick of picks) {
		const attempt = attemptByDecision.get(pick.decisionId);
		if (!attempt || attempt.organizationId !== pick.organizationId) continue;
		const success = calibrationSuccess(attempt);
		if (success === null) continue;
		const key = JSON.stringify([
			pick.organizationId,
			pick.route,
			attempt.workKind,
		]);
		const group = groups.get(key) ?? {
			organizationId: pick.organizationId,
			route: pick.route,
			workKind: attempt.workKind,
			sampleCount: 0,
			predictionSum: 0,
			estimateSum: 0,
			successes: 0,
			estimates: [],
			corrected: {
				sampleCount: 0,
				successes: 0,
				predictionSum: 0,
				estimateSum: 0,
			},
		};
		group.sampleCount++;
		group.predictionSum += pick.expectedSuccess;
		group.estimateSum += pick.estimate;
		group.estimates.push(pick.estimate);
		if (success) group.successes++;
		if (pick.offset !== 0) {
			group.corrected.sampleCount++;
			group.corrected.predictionSum += pick.expectedSuccess;
			group.corrected.estimateSum += pick.estimate;
			if (success) group.corrected.successes++;
		}
		groups.set(key, group);
	}
	return [...groups.values()].map((group) => {
		const meanPrediction = group.predictionSum / group.sampleCount;
		const actualRate = group.successes / group.sampleCount;
		return {
			organizationId: group.organizationId,
			route: group.route,
			workKind: group.workKind,
			sampleCount: group.sampleCount,
			meanPrediction,
			meanEstimate: group.estimateSum / group.sampleCount,
			actualRate,
			difference: actualRate - meanPrediction,
			estimates: group.estimates,
			corrected: group.corrected,
		};
	});
}

/** Stable identity for one organization, route and kind of Work. */
export function calibrationKey(
	row: Pick<CalibrationRow, "organizationId" | "route" | "workKind">,
) {
	return JSON.stringify([row.organizationId, row.route, row.workKind]);
}

/** Mean calibrated estimate over the picks' uncalibrated estimates. */
function meanCalibrated(estimates: readonly number[], offset: number) {
	let sum = 0;
	for (const estimate of estimates) sum += calibrateEstimate(estimate, offset);
	return sum / estimates.length;
}

/**
 * The offset that brings the picks' mean calibrated estimate to the measured
 * success rate, within the bound. The mean rises with the offset, so a
 * bisection finds it.
 */
export function solveCalibrationOffset(
	estimates: readonly number[],
	actualRate: number,
) {
	if (!estimates.length) return 0;
	let low = MIN_CALIBRATION_OFFSET;
	let high = MAX_POSITIVE_CALIBRATION_OFFSET;
	if (meanCalibrated(estimates, low) >= actualRate) return low;
	if (meanCalibrated(estimates, high) <= actualRate) return high;
	for (let step = 0; step < 40; step++) {
		const middle = (low + high) / 2;
		if (meanCalibrated(estimates, middle) < actualRate) low = middle;
		else high = middle;
	}
	return Math.round(((low + high) / 2) * 1000) / 1000;
}

/** The latest recorded adjustment for one organization, route and kind of Work. */
export interface CurrentCalibration {
	organizationId: string;
	route: string;
	workKind: string;
	action: "adjusted" | "rolled_back" | "cleared";
	offset: number;
	createdAt: string;
}

export interface CalibrationChange {
	organizationId: string;
	route: string;
	workKind: string;
	action: CurrentCalibration["action"];
	offset: number;
	previousOffset: number;
	sampleCount: number;
	meanEstimate: number | null;
	actualRate: number | null;
	reason: string;
}

/** One line of the calibration report, after this run's changes. */
export interface CalibrationReportRow {
	organizationId: string;
	route: string;
	workKind: string;
	sampleCount: number;
	meanEstimate: number;
	offset: number;
	meanCalibrated: number;
	actualRate: number;
	/** actualRate - meanCalibrated: what remains after the offset. */
	gap: number;
	/** Rolled back recently, so not corrected until the hold ends. */
	held: boolean;
}

/** How far the corrected picks' predictions and their uncorrected estimates missed. */
function correctionMisses(corrected: CalibrationRow["corrected"]) {
	if (corrected.sampleCount < ROLLBACK_MIN_SAMPLES) return null;
	const rate = corrected.successes / corrected.sampleCount;
	return {
		rate,
		correctedMiss: Math.abs(
			rate - corrected.predictionSum / corrected.sampleCount,
		),
		uncorrectedMiss: Math.abs(
			rate - corrected.estimateSum / corrected.sampleCount,
		),
	};
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const distance = (value: number) => `${(value * 100).toFixed(1)} points`;
const points = (value: number) =>
	`${value > 0 ? "+" : ""}${(value * 100).toFixed(1)} points`;

/**
 * Decide each route and kind of Work's correction from its measured rows and
 * the current adjustments, and report what remains.
 *
 * The offset is solved from the picks' uncalibrated estimates, so a repeat
 * run on the same picks changes nothing. A correction whose own picks landed
 * clearly further from their outcomes than the uncorrected estimates is
 * rolled back and held at zero for a week. A correction with no measured
 * picks left in the window is cleared.
 */
export function planCalibrationAdjustments(
	rows: readonly CalibrationRow[],
	current: readonly CurrentCalibration[],
	now: Date,
) {
	const currentByKey = new Map(
		current.map((row) => [calibrationKey(row), row]),
	);
	const changes: CalibrationChange[] = [];
	const report: CalibrationReportRow[] = [];
	const measured = new Set<string>();
	for (const row of rows) {
		const key = calibrationKey(row);
		measured.add(key);
		const existing = currentByKey.get(key);
		const previousOffset = existing?.offset ?? 0;
		const held =
			existing?.action === "rolled_back" &&
			now.getTime() - Date.parse(existing.createdAt) <
				ROLLBACK_HOLD_DAYS * DAY_MS;
		const base = {
			organizationId: row.organizationId,
			route: row.route,
			workKind: row.workKind,
			previousOffset,
			sampleCount: row.sampleCount,
			meanEstimate: row.meanEstimate,
			actualRate: row.actualRate,
		};
		const rollback = correctionMisses(row.corrected);
		let offset = previousOffset;
		let rolledBack = false;
		if (
			previousOffset !== 0 &&
			rollback &&
			rollback.correctedMiss > rollback.uncorrectedMiss + ROLLBACK_WORSE_BY
		) {
			offset = 0;
			rolledBack = true;
			changes.push({
				...base,
				action: "rolled_back",
				offset,
				reason:
					`Rolled back ${points(previousOffset)}: ${row.corrected.sampleCount} corrected picks ` +
					`missed their ${percent(rollback.rate)} success by ${distance(rollback.correctedMiss)} versus ` +
					`${distance(rollback.uncorrectedMiss)} uncorrected.`,
			});
		} else if (!held) {
			const target = solveCalibrationOffset(row.estimates, row.actualRate);
			const overCap = previousOffset > MAX_POSITIVE_CALIBRATION_OFFSET;
			if (overCap || Math.abs(target - previousOffset) >= MIN_OFFSET_CHANGE) {
				offset = target;
				changes.push({
					...base,
					action: "adjusted",
					offset,
					reason:
						`${row.sampleCount} picks estimated ${percent(row.meanEstimate)} before calibration; ` +
						`${percent(row.actualRate)} succeeded. Offset ${points(previousOffset)} to ${points(offset)}.` +
						(overCap || offset === MAX_POSITIVE_CALIBRATION_OFFSET
							? ` Positive offsets are capped at ${points(MAX_POSITIVE_CALIBRATION_OFFSET)}.`
							: ""),
				});
			}
		}
		const calibrated = meanCalibrated(row.estimates, offset);
		report.push({
			organizationId: row.organizationId,
			route: row.route,
			workKind: row.workKind,
			sampleCount: row.sampleCount,
			meanEstimate: row.meanEstimate,
			offset,
			meanCalibrated: calibrated,
			actualRate: row.actualRate,
			gap: row.actualRate - calibrated,
			held: held || rolledBack,
		});
	}
	for (const existing of current) {
		if (existing.offset === 0 || measured.has(calibrationKey(existing)))
			continue;
		changes.push({
			organizationId: existing.organizationId,
			route: existing.route,
			workKind: existing.workKind,
			action: "cleared",
			offset: 0,
			previousOffset: existing.offset,
			sampleCount: 0,
			meanEstimate: null,
			actualRate: null,
			reason: `No settled picks in the window; offset ${points(existing.offset)} removed.`,
		});
	}
	return { changes, report };
}

/** Report rows whose remaining gap is at least the threshold, in either direction. */
export function calibrationGaps(report: readonly CalibrationReportRow[]) {
	return report.filter(
		(row) => Math.abs(row.gap) >= CALIBRATION_GAP_THRESHOLD - 1e-9,
	);
}
