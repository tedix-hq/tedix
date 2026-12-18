import { isolateColo } from "@tedix/worker-kit/colo";

/** Logs where a charge or hold spent its time: D1 reads on a cache miss, or the rest. */
export function walletAdmissionTiming(
	route: "charge" | "hold",
	startMs: number,
) {
	let snapshotMs = 0;
	let budgetsMs = 0;
	let mark = startMs;
	const lap = () => {
		const now = Date.now();
		const ms = now - mark;
		mark = now;
		return ms;
	};
	return {
		snapshot: () => {
			snapshotMs = lap();
		},
		budgets: () => {
			budgetsMs = lap();
		},
		done: <T extends { allowed: boolean; code?: string }>(result: T): T => {
			console.log(
				JSON.stringify({
					_tr: "wallet_admission",
					route,
					outcome: result.allowed ? "allowed" : result.code,
					snapshotMs,
					budgetsMs,
					totalMs: Date.now() - startMs,
					colo: isolateColo() ?? "pending",
				}),
			);
			return result;
		},
	};
}
