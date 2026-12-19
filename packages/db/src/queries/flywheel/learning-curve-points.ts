export interface LearningCurvePoint {
	phase: "baseline" | "recent";
	fromEpisode: number;
	cumulativeEpisodes: number;
	episodeCount: number;
	successRate: number;
	averageSteps: number;
	averageDurationMs: number | null;
	durationSamples: number;
	averageTokenCost: number | null;
	tokenCostSamples: number;
	workItemLinkRate: number;
}

export function mergeLearningCurvePoints(
	points: LearningCurvePoint[],
	phase: LearningCurvePoint["phase"],
): LearningCurvePoint | null {
	const selected = points.filter((point) => point.phase === phase);
	const episodeCount = selected.reduce(
		(sum, point) => sum + point.episodeCount,
		0,
	);
	if (episodeCount === 0) return null;
	const weighted = (key: "successRate" | "averageSteps" | "workItemLinkRate") =>
		selected.reduce((sum, point) => sum + point[key] * point.episodeCount, 0) /
		episodeCount;
	const nullableWeighted = (key: "averageDurationMs" | "averageTokenCost") => {
		const sampleKey =
			key === "averageDurationMs" ? "durationSamples" : "tokenCostSamples";
		const available = selected.filter((point) => point[key] !== null);
		const samples = available.reduce((sum, point) => sum + point[sampleKey], 0);
		if (samples === 0) return null;
		return (
			available.reduce(
				(sum, point) => sum + (point[key] ?? 0) * point[sampleKey],
				0,
			) / samples
		);
	};
	const averageDurationMs = nullableWeighted("averageDurationMs");
	const averageTokenCost = nullableWeighted("averageTokenCost");
	return {
		phase,
		fromEpisode: Math.min(...selected.map((point) => point.fromEpisode)),
		cumulativeEpisodes: Math.max(
			...selected.map((point) => point.cumulativeEpisodes),
		),
		episodeCount,
		successRate: Math.round(weighted("successRate") * 1000) / 1000,
		averageSteps: Math.round(weighted("averageSteps") * 100) / 100,
		averageDurationMs:
			averageDurationMs === null
				? null
				: Math.round(averageDurationMs * 100) / 100,
		durationSamples: selected.reduce(
			(sum, point) => sum + point.durationSamples,
			0,
		),
		averageTokenCost:
			averageTokenCost === null
				? null
				: Math.round(averageTokenCost * 100) / 100,
		tokenCostSamples: selected.reduce(
			(sum, point) => sum + point.tokenCostSamples,
			0,
		),
		workItemLinkRate: Math.round(weighted("workItemLinkRate") * 1000) / 1000,
	};
}
