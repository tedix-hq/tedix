import type { LaneObservation } from "./lane-telemetry";

// Each snapshot repeats earlier requests. Never count polls or aggregate usage
// as separate requests, even when the terminal report repeats the snapshot.
export function contextCostMonitor(
	ratePerMillion: number | undefined,
	warn: (message: string) => void,
) {
	let large = false;
	let repeated = false;
	return (samples: LaneObservation["usageSamples"]) => {
		if (!samples || (large && repeated)) return;
		for (const [index, sample] of samples.entries()) {
			if (sample.granularity === "aggregate") continue;
			const { input, cached, cacheWrite, modelContextWindow } = sample;
			const prior = samples[index - 1];
			const reasons = [];
			if (
				!large &&
				(input >= 100_000 ||
					(modelContextWindow && input >= modelContextWindow * 0.75))
			) {
				large = true;
				reasons.push(
					`Large context: ${input} input tokens (${cached} cache reads, ${cacheWrite} cache writes)`,
				);
			}
			if (
				!repeated &&
				cacheWrite >= 32_000 &&
				prior &&
				prior.granularity !== "aggregate" &&
				prior.model === sample.model &&
				prior.cacheWrite >= 32_000
			) {
				repeated = true;
				reasons.push(
					`Repeated cache writes: ${prior.cacheWrite + cacheWrite} tokens across two consecutive requests`,
				);
			}
			if (!reasons.length) continue;
			const estimate = ratePerMillion
				? ` This request at the budget rate: ~$${(((input + sample.output) * ratePerMillion) / 1_000_000).toFixed(3)}.`
				: " Cache writes can cost more than reads.";
			warn(
				`${reasons.join(". ")}.${estimate} Save progress before compacting. Keep the prompt prefix stable and limit tool output.`,
			);
		}
	};
}
