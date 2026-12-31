const stages = [
	"screenSetup",
	"transcription",
	"frameWait",
	"freshness",
	"capture",
	"encode",
	"plan",
	"correction",
	"review",
	"dispatch",
] as const;
type Stage = (typeof stages)[number];

const results = [
	"reportedDone",
	"wrongWindow",
	"localTimeout",
	"localConnection",
	"localIncomplete",
	"localHttpError",
	"localEmpty",
	"localMalformed",

	"stopped",
	"interrupted",
	"reviewExpired",
	"declined",
	"frameTimeout",
	"requestTimeout",
	"firstStepTimeout",
	"other",
] as const;
type Result = (typeof results)[number];

const maxSamples = 192;
const maxMs = 30 * 60_000;

export function macTurnTiming(now = () => performance.now()) {
	const start = now();
	const samples: [Stage, number, number][] = [];
	return {
		stage(stage: Stage) {
			const at = now();
			return () => {
				if (samples.length < maxSamples)
					samples.push([stage, Math.round(at - start), Math.round(now() - at)]);
			};
		},
		report(result: Result) {
			return { result, totalMs: Math.round(now() - start), samples };
		},
	};
}

/** Rebuild from a fixed vocabulary. IPC may never put user content in this log. */
export function safeMacTurnTiming(value: unknown) {
	if (!value || typeof value !== "object") return;
	const { result, totalMs, samples } = value as Record<string, unknown>;
	const duration = (n: unknown): n is number =>
		typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= maxMs;
	if (
		!results.some((item) => item === result) ||
		!duration(totalMs) ||
		!Array.isArray(samples) ||
		samples.length > maxSamples
	)
		return;
	const checked = [];
	for (const entry of samples) {
		if (!Array.isArray(entry) || entry.length !== 3) return;
		const [stage, at, ms] = entry;
		const name = stages.find((item) => item === stage);
		if (!name || !duration(at) || !duration(ms) || at + ms > totalMs + 1)
			return;
		checked.push([name, at, ms]);
	}
	return { result, totalMs, samples: checked };
}
