/**
 * Local timing only. It records how long each part of a Control Mac turn took
 * and writes one line to the local log. It never records words, screens,
 * targets or results, and nothing leaves the machine.
 */
export type TurnPhase = "speech" | "planning" | "review" | "dispatch";

export type TurnEnd = "done" | "timeout" | "cancelled" | "failed";

export function turnTiming(
	write: (line: string) => void,
	now: () => number = () => performance.now(),
) {
	let open = new Map<TurnPhase, number>();
	let totals = new Map<TurnPhase, number>();
	function stop(phase: TurnPhase) {
		const since = open.get(phase);
		if (since === undefined) return;
		open.delete(phase);
		totals.set(phase, (totals.get(phase) ?? 0) + now() - since);
	}
	return {
		start(phase: TurnPhase) {
			if (!open.has(phase)) open.set(phase, now());
		},
		stop,
		/** Runs `work` and records how long it took in `phase`. */
		async time<T>(phase: TurnPhase, work: Promise<T>): Promise<T> {
			this.start(phase);
			try {
				return await work;
			} finally {
				stop(phase);
			}
		},
		finish(end: TurnEnd) {
			for (const phase of [...open.keys()]) stop(phase);
			if (totals.size === 0) return;
			const parts = [...totals]
				.map(([phase, ms]) => `${phase} ${Math.round(ms)} ms`)
				.join(", ");
			write(`Control Mac timing: ${parts}; ${end}`);
			totals = new Map();
		},
	};
}
