import type { LearningCurveCohort } from "./learning-curve-episodes";
import type { LearningCurvePoint } from "./learning-curve-points";

export interface LearningCurveRegressionAlert {
	cohort: LearningCurveCohort;
	taskType: string;
	metric: "success_rate" | "steps" | "duration" | "token_cost";
	severity: "warning" | "critical";
	baseline: number;
	recent: number;
	delta: number;
	message: string;
}

/**
 * Baseline-vs-recent learning-trend envelope, shared by the learning-curve
 * regression alerts, curve direction, and the reference-class trend
 * verdict (queries/reference-class.ts), so both surfaces call the same
 * movement a regression or an improvement.
 */
export const LEARNING_TREND_THRESHOLDS = {
	/** Regressing when success rate drops by more than this (absolute). */
	successDrop: 0.1,
	/** Improving when success rate gains at least this (absolute). */
	successGain: 0.05,
	/** Regressing when duration grows beyond baseline × this factor (>25%). */
	durationGrowthFactor: 1.25,
	/** Improving when steps/duration/cost shrink to ≤ baseline × this factor. */
	improvementShrinkFactor: 0.9,
} as const;

export function buildLearningCurveAlerts(
	cohort: LearningCurveCohort,
	taskType: string,
	baseline: LearningCurvePoint | null,
	recent: LearningCurvePoint | null,
): LearningCurveRegressionAlert[] {
	if (
		!baseline ||
		!recent ||
		baseline.episodeCount < 2 ||
		recent.episodeCount < 2
	) {
		return [];
	}
	const alerts: LearningCurveRegressionAlert[] = [];
	const push = (
		metric: LearningCurveRegressionAlert["metric"],
		baselineValue: number,
		recentValue: number,
		threshold: number,
		criticalThreshold: number,
	) => {
		const delta = Math.round((recentValue - baselineValue) * 1000) / 1000;
		if (delta <= threshold) return;
		const severity = delta >= criticalThreshold ? "critical" : "warning";
		alerts.push({
			cohort,
			taskType,
			metric,
			severity,
			baseline: baselineValue,
			recent: recentValue,
			delta,
			message: `${taskType} ${metric.replaceAll("_", " ")} regressed from ${baselineValue} to ${recentValue}`,
		});
	};
	const successDrop = baseline.successRate - recent.successRate;
	if (successDrop > LEARNING_TREND_THRESHOLDS.successDrop) {
		alerts.push({
			cohort,
			taskType,
			metric: "success_rate",
			severity: successDrop >= 0.25 ? "critical" : "warning",
			baseline: baseline.successRate,
			recent: recent.successRate,
			delta:
				Math.round((recent.successRate - baseline.successRate) * 1000) / 1000,
			message: `${taskType} success rate regressed from ${baseline.successRate} to ${recent.successRate}`,
		});
	}
	push("steps", baseline.averageSteps, recent.averageSteps, 1, 3);
	if (
		baseline.averageDurationMs !== null &&
		recent.averageDurationMs !== null
	) {
		push(
			"duration",
			baseline.averageDurationMs,
			recent.averageDurationMs,
			Math.max(
				1000,
				baseline.averageDurationMs *
					(LEARNING_TREND_THRESHOLDS.durationGrowthFactor - 1),
			),
			Math.max(5000, baseline.averageDurationMs * 0.75),
		);
	}
	if (baseline.averageTokenCost !== null && recent.averageTokenCost !== null) {
		push(
			"token_cost",
			baseline.averageTokenCost,
			recent.averageTokenCost,
			Math.max(500, baseline.averageTokenCost * 0.25),
			Math.max(2000, baseline.averageTokenCost * 0.75),
		);
	}
	return alerts;
}
