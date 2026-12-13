import { routeLabel, type RoutingScore } from "./routing-score";

/** An absolute gap above this many percentage points files a Work Item. */
export const CALIBRATION_GAP_THRESHOLD = 0.15;

/** Float slack so a gap of exactly the threshold is not filed. */
const GAP_EPSILON = 1e-9;

export interface CalibrationPick {
	decisionId: string;
	organizationId: string;
	/** Recorded `expectedSuccess` of the route the pick chose. */
	expectedSuccess: number;
	route: string;
}

/** The settled Attempt that a pick's decision produced, with its outcome rules applied. */
export interface CalibrationAttempt {
	decisionId: string;
	organizationId: string;
	workKind: string;
	outcome: string | null;
	reworkedAt: string | null;
	/** Failed for a reason outside the model's control (runner, environment, capacity). */
	infrastructureFailure: boolean;
}

export interface CalibrationRow {
	organizationId: string;
	route: string;
	workKind: string;
	sampleCount: number;
	meanPrediction: number;
	actualRate: number;
	/** actualRate - meanPrediction, as a fraction (0.2 is 20 points). */
	difference: number;
}

/**
 * True for a success, false for a failure, null when the Attempt does not
 * count at all (cancelled, expired, unsettled, or an infrastructure failure).
 */
export function calibrationSuccess(
	attempt: Pick<
		CalibrationAttempt,
		"outcome" | "reworkedAt" | "infrastructureFailure"
	>,
): boolean | null {
	if (!attempt.outcome) return null;
	if (attempt.outcome === "cancelled" || attempt.outcome === "expired")
		return null;
	if (
		(attempt.outcome === "failed" || attempt.outcome === "rejected") &&
		attempt.infrastructureFailure
	)
		return null;
	return (
		(attempt.outcome === "succeeded" ||
			attempt.outcome === "landed_unverified") &&
		!attempt.reworkedAt
	);
}

/** The pick's recorded prediction for the route it chose, or null when none was recorded. */
export function pickPrediction(detail: RoutingScore | null | undefined) {
	if (!detail?.chosen) return null;
	const choice = detail.choices.find((row) => row.key === detail.chosen);
	return typeof choice?.expectedSuccess === "number"
		? { expectedSuccess: choice.expectedSuccess, route: routeLabel(choice) }
		: null;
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
			successes: number;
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
			successes: 0,
		};
		group.sampleCount++;
		group.predictionSum += pick.expectedSuccess;
		if (success) group.successes++;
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
			actualRate,
			difference: actualRate - meanPrediction,
		};
	});
}

/** Rows whose absolute gap is above the threshold, in percentage points. */
export function calibrationGaps(rows: readonly CalibrationRow[]) {
	return rows.filter(
		(row) => Math.abs(row.difference) > CALIBRATION_GAP_THRESHOLD + GAP_EPSILON,
	);
}

/** Stable identity for one organization, route and kind of Work. */
export function calibrationKey(
	row: Pick<CalibrationRow, "organizationId" | "route" | "workKind">,
) {
	return `routing-calibration:${row.organizationId}:${row.route}:${row.workKind}`;
}

/**
 * Split gaps into rows to file and rows that already have an open item. Keys
 * are added as they are planned, so one run never files the same key twice.
 */
export function planCalibrationFilings(
	gaps: readonly CalibrationRow[],
	openKeys: ReadonlySet<string>,
) {
	const seen = new Set(openKeys);
	const file: CalibrationRow[] = [];
	const duplicate: CalibrationRow[] = [];
	for (const row of gaps) {
		const key = calibrationKey(row);
		if (seen.has(key)) {
			duplicate.push(row);
			continue;
		}
		seen.add(key);
		file.push(row);
	}
	return { file, duplicate };
}
