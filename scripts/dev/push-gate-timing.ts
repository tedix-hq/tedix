import type { GateVerdict } from "./push-gate-failure";
import type { CandidateTiming } from "./push-train-types";

export function gateTimings(stderr: string): CandidateTiming["gates"] {
	const timings: CandidateTiming["gates"] = [];
	const prefix = "pre-push-timing: ";
	for (const line of stderr.split("\n")) {
		if (!line.startsWith(prefix)) continue;
		try {
			const { name, outcome, ms } = JSON.parse(line.slice(prefix.length));
			if (
				typeof name === "string" &&
				typeof outcome === "string" &&
				Number.isFinite(ms)
			)
				timings.push({ name, outcome, ms });
		} catch {
			// Diagnostics do not decide whether a push passed.
		}
	}
	return timings;
}

export function gateTimedOut(
	verdict: GateVerdict | null | undefined,
	gates: CandidateTiming["gates"],
): boolean {
	return (
		verdict?.kind === "infrastructure" &&
		(verdict.timedOut === true ||
			gates.some(
				({ name, outcome }) => name === verdict.gate && outcome === "timed out",
			))
	);
}
