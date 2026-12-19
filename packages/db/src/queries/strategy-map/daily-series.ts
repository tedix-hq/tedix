import type { FlywheelAccess } from "../flywheel/learning-curve-episodes";
import {
	evaluateStrategyMapHypothesis,
	STRATEGY_MAP_MIN_PAIRED_BUCKETS,
	STRATEGY_MAP_SUPPORT_THRESHOLD,
	type DailyRateSeries,
	type StrategyMapHypothesis,
} from "./hypotheses";

export interface StrategyMapValidation {
	tediId: string;
	orgId: string;
	windowDays: number;
	maxLagDays: number;
	since: string;
	generatedAt: string;
	/** Daily buckets in the window (windowDays UTC calendar days). */
	bucketCount: number;
	minPairedBuckets: number;
	supportThreshold: number;
	hypotheses: StrategyMapHypothesis[];
	summary: {
		supported: number;
		unsupported: number;
		insufficientData: number;
	};
}

interface SkillUsageDailyRow {
	day: string;
	total: number;
	reused: number;
}

interface DecisionCreatedDailyRow {
	day: string;
	decisions: number;
	linked: number;
	cited: number;
}

interface DecisionCompletedDailyRow {
	day: string;
	completed: number;
	successes: number;
	partials: number;
	unverified: number;
}

interface FactDailyRow {
	day: string;
	created: number;
	consolidated: number;
}

function utcDayKeys(since: Date, dayCount: number): string[] {
	const keys: string[] = [];
	for (let index = 0; index < dayCount; index++) {
		keys.push(
			new Date(since.getTime() + index * 24 * 60 * 60 * 1000)
				.toISOString()
				.slice(0, 10),
		);
	}
	return keys;
}

function toSeries<Row extends { day: string }>(
	rows: Row[],
	dayKeys: string[],
	toRate: (row: Row) => number | null,
): DailyRateSeries {
	const byDay = new Map(rows.map((row) => [row.day, row]));
	return dayKeys.map((day) => {
		const row = byDay.get(day);
		if (!row) return null;
		return toRate(row);
	});
}

function ratio(numerator: number, denominator: number): number | null {
	if (denominator <= 0) return null;
	return Math.min(1, numerator / denominator);
}

/**
 * Assemble UTC daily rates for the strategy-map hypotheses that link the
 * learning, process, and outcome stages of the flywheel benchmark.
 */
export function buildStrategyMapValidation(input: {
	access: FlywheelAccess;
	windowDays: number;
	maxLagDays: number;
	since: Date;
	generatedAt: string;
	skillUsageDaily: SkillUsageDailyRow[];
	decisionCreatedDaily: DecisionCreatedDailyRow[];
	decisionCompletedDaily: DecisionCompletedDailyRow[];
	factDaily: FactDailyRow[];
}): StrategyMapValidation {
	const dayKeys = utcDayKeys(input.since, input.windowDays);

	// Leading indicators (learning/process discipline).
	const skillReuseRate = toSeries(input.skillUsageDaily, dayKeys, (row) =>
		ratio(Number(row.reused), Number(row.total)),
	);
	const linkedEpisodeRate = toSeries(
		input.decisionCreatedDaily,
		dayKeys,
		(row) => ratio(Number(row.linked), Number(row.decisions)),
	);
	const consolidationRate = toSeries(input.factDaily, dayKeys, (row) =>
		ratio(Number(row.consolidated), Number(row.created)),
	);

	// Lagging outcomes.
	const decisionSuccessRate = toSeries(
		input.decisionCompletedDaily,
		dayKeys,
		(row) =>
			ratio(
				Number(row.successes) + 0.5 * Number(row.partials),
				Number(row.completed),
			),
	);
	// Completion quality = proof-verified terminal share (WS1: a success claim
	// without a proof ref settles as `unverified`).
	const completionQualityRate = toSeries(
		input.decisionCompletedDaily,
		dayKeys,
		(row) =>
			ratio(
				Number(row.completed) - Number(row.unverified),
				Number(row.completed),
			),
	);
	// Citation rate is the day-bucketable member of the retrieval/citation
	// pair: per-day retrieval cannot be reconstructed from `access_count` +
	// `last_accessed_at` (a single latest-access timestamp, not a ledger).
	const citationRate = toSeries(input.decisionCreatedDaily, dayKeys, (row) =>
		ratio(Number(row.cited), Number(row.decisions)),
	);

	const hypotheses: StrategyMapHypothesis[] = [
		evaluateStrategyMapHypothesis({
			key: "skill_reuse_to_decision_success",
			leading: "skill_reuse_rate",
			lagging: "decision_success_rate",
			chain: "process → outcome",
			leadingSeries: skillReuseRate,
			laggingSeries: decisionSuccessRate,
			maxLag: input.maxLagDays,
		}),
		evaluateStrategyMapHypothesis({
			key: "linked_episodes_to_completion_quality",
			leading: "linked_episode_rate",
			lagging: "completion_quality_rate",
			chain: "learning → process",
			leadingSeries: linkedEpisodeRate,
			laggingSeries: completionQualityRate,
			maxLag: input.maxLagDays,
		}),
		evaluateStrategyMapHypothesis({
			key: "consolidation_to_citation",
			leading: "consolidation_rate",
			lagging: "citation_rate",
			chain: "learning → process",
			leadingSeries: consolidationRate,
			laggingSeries: citationRate,
			maxLag: input.maxLagDays,
		}),
	];

	return {
		tediId: input.access.tediId,
		orgId: input.access.orgId,
		windowDays: input.windowDays,
		maxLagDays: input.maxLagDays,
		since: input.since.toISOString(),
		generatedAt: input.generatedAt,
		bucketCount: dayKeys.length,
		minPairedBuckets: STRATEGY_MAP_MIN_PAIRED_BUCKETS,
		supportThreshold: STRATEGY_MAP_SUPPORT_THRESHOLD,
		hypotheses,
		summary: {
			supported: hypotheses.filter((h) => h.verdict === "supported").length,
			unsupported: hypotheses.filter((h) => h.verdict === "unsupported").length,
			insufficientData: hypotheses.filter(
				(h) => h.verdict === "insufficient_data",
			).length,
		},
	};
}
